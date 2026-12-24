//! The terminal's setup and restore, and the interface's event loop on it.
use super::{
    App, Effect, Exit,
    chrome::{self, Chrome, Progress},
    dialogs,
};
use crate::{
    config::Config,
    controller::Controller,
    events::Events,
    style::{self, Palette},
    text::Profile,
};
use crossterm::{
    cursor::{Hide, Show},
    event::{
        DisableBracketedPaste, EnableBracketedPaste, Event as Input, EventStream, KeyEventKind,
        MouseEventKind,
    },
    execute, queue,
    terminal::{
        Clear, ClearType, EnterAlternateScreen, LeaveAlternateScreen, disable_raw_mode,
        enable_raw_mode,
    },
};
use futures_util::{Stream, StreamExt};
use graphite_meter_net::Pool;
use graphite_meter_proto::origin::Origin;
use ratatui_core::{backend::Backend, buffer::Buffer};
use ratatui_crossterm::CrosstermBackend;
use std::{
    future::poll_fn,
    io::{self, BufWriter, IsTerminal, Write},
    pin::pin,
    sync::Arc,
    task::Poll,
    time::Instant,
};
use tokio::sync::mpsc::UnboundedReceiver;

/// Runs the interface until it quits; a burst of measurement events costs one draw at the next frame.
pub async fn interactive(
    config: Config,
    kept: Option<Origin>,
    runtimes: Arc<Pool>,
    mut signals: UnboundedReceiver<u8>,
) -> io::Result<Exit> {
    let var = |name: &str| std::env::var(name).ok();
    let (profile, progress) = (style::profile(true, var), chrome::progress(var));
    let session = Session::enter(progress)?;
    // The answer is read before the input stream starts, which would take it for keys.
    let asked = io::stdin()
        .is_terminal()
        .then(|| tokio::task::spawn_blocking(|| style::ask(style::ANSWER)));
    let answer = match asked {
        Some(asked) => asked.await.unwrap_or_default(),
        None => style::Answer::default(),
    };
    let palette = answer
        .background
        .map_or_else(|| Palette::new(true), Palette::over);
    let mut terminal = CrosstermBackend::new(BufWriter::with_capacity(1 << 16, io::stdout()));
    let mut screen = Screen::default();
    let (events, mut received) = Events::channel();
    let mut controller = Controller::new(true, runtimes, events);
    // A read error ends the input, which quits, instead of polling a broken terminal again.
    let input = EventStream::new().take_while(|input| std::future::ready(input.is_ok()));
    let mut input = pin!(input.filter_map(|input| std::future::ready(input.ok())));
    let mut app = App::new(config, kept, (profile, palette), Instant::now());
    // Ctrl+C while the terminal was asked quits, as it does at setup.
    if answer.interrupted {
        return Ok(app.exit());
    }
    let mut painted = Instant::now();
    let mut frame = pin!(tokio::time::sleep_until(painted.into()));
    let mut scheduled = true;
    let (mut changed, mut resized) = (true, true);
    let mut held = None;
    loop {
        let (mut effects, mut paint, mut from_input, mut ticked) =
            (Vec::new(), false, false, false);
        let hovered = app.hovered();
        tokio::select! {
            biased;
            Some(status) = signals.recv() => {
                effects = app.signal(status);
                paint = true;
            }
            event = async {
                match held.take() {
                    Some(event) => Some(event),
                    None => input.next().await,
                }
            } => {
                from_input = true;
                take_input(&mut app, event, Instant::now(), &mut effects, &mut paint, &mut resized);
            }
            _ = &mut frame, if scheduled => {
                effects = app.tick(Instant::now());
                (paint, ticked) = (true, true);
            }
            Some(event) = received.recv() => {
                changed = true;
                effects = app.event(&event, Instant::now());
            }
        }
        let now = Instant::now();
        while let Ok(status) = signals.try_recv() {
            effects.extend(app.signal(status));
            paint = true;
        }
        if from_input {
            for _ in 0..256 {
                if effects.contains(&Effect::Quit) {
                    break;
                }
                match poll_fn(|cx| Poll::Ready(input.as_mut().poll_next(cx))).await {
                    // A press or the wheel lands on what is drawn, so it waits for this batch's frame.
                    Poll::Ready(Some(event @ Input::Mouse(_))) if immediate(&event) => {
                        held = Some(event);
                        break;
                    }
                    Poll::Ready(event) => {
                        take_input(&mut app, event, now, &mut effects, &mut paint, &mut resized);
                    }
                    Poll::Pending => break,
                }
            }
        }
        while let Ok(event) = received.try_recv() {
            changed = true;
            effects.extend(app.event(&event, now));
        }
        paint |= app.hovered() != hovered;
        if scheduled && !ticked && frame.deadline().into_std() <= now {
            effects.extend(app.tick(now));
            paint = true;
        }
        for effect in effects {
            match effect {
                Effect::Command(command) => controller.command(*command),
                Effect::OpenBrowser(url) => dialogs::browse(&url),
                // A few bytes on local disk, written in order, so turning remembering off never loses to an earlier on.
                Effect::Remember(origin) => {
                    if let Some(path) = crate::config::kept_server() {
                        crate::config::remember(&path, &origin);
                    }
                }
                Effect::Forget => {
                    if let Some(path) = crate::config::kept_server() {
                        crate::config::forget(&path);
                    }
                }
                Effect::Quit => {
                    let at_once = app.running();
                    drop((terminal, session));
                    if !at_once {
                        controller.close().await;
                    }
                    return Ok(app.exit());
                }
            }
        }
        if paint {
            changed = false;
            screen.draw(
                &mut terminal,
                &mut app,
                progress,
                std::mem::take(&mut resized),
            )?;
            painted = app.now;
        }
        let next = app.next_frame(painted, changed);
        scheduled = next.is_some();
        if let Some(at) = next
            && at != frame.deadline().into_std()
        {
            frame.as_mut().reset(at.into());
        }
    }
}

fn immediate(event: &Input) -> bool {
    match event {
        Input::Mouse(mouse) => !matches!(
            mouse.kind,
            MouseEventKind::Moved | MouseEventKind::Drag(_) | MouseEventKind::Up(_)
        ),
        Input::Key(key) => key.kind != KeyEventKind::Release,
        _ => true,
    }
}

fn take_input(
    app: &mut App,
    event: Option<Input>,
    now: Instant,
    effects: &mut Vec<Effect>,
    paint: &mut bool,
    resized: &mut bool,
) {
    *paint |= event.as_ref().is_none_or(immediate);
    *resized |= matches!(&event, Some(Input::Resize(..)));
    match event {
        Some(event) => effects.extend(app.input(event, now)),
        None => effects.push(Effect::Quit),
    }
}

#[derive(Default)]
struct Screen {
    current: Buffer,
    previous: Buffer,
    shown: Chrome,
}

impl Screen {
    /// Draws a frame's changed cells, chrome and progress bar in one synchronized write; an unchanged frame writes nothing.
    fn draw(
        &mut self,
        out: &mut CrosstermBackend<BufWriter<io::Stdout>>,
        app: &mut App,
        progress: bool,
        resized: bool,
    ) -> io::Result<()> {
        if resized {
            let area = out.size()?.into();
            self.current.resize(area);
            self.previous.resize(area);
            self.previous.reset();
        }
        let mut drawn = app.draw(&mut self.current, Instant::now());
        if !progress {
            drawn.progress = Progress::None;
        }
        let mut diff = self.previous.diff_iter(&self.current).peekable();
        let redraw = resized || diff.peek().is_some();
        let bytes = drawn.bytes(Some(&self.shown), redraw, app.profile);
        if redraw || !bytes.is_empty() {
            out.write_all(b"\x1b[?2026h")?;
            if resized {
                queue!(out, Clear(ClearType::All))?;
            }
            if redraw {
                out.draw(diff)?;
                std::mem::swap(&mut self.current, &mut self.previous);
            }
            out.write_all(&bytes)?;
            out.write_all(b"\x1b[?2026l")?;
            Write::flush(out)?;
            self.shown = drawn;
        }
        self.current.reset();
        Ok(())
    }
}

/// Pushes the window title and reports every pointer move in SGR form, so what the pointer rests on lights up.
const ENTER: &[u8] = b"\x1b[22;0t\x1b[?1003h\x1b[?1006h";
const LEAVE: &[u8] = b"\x1b[?2026l\x1b[?1006l\x1b[?1003l\x1b[23;0t";

/// The terminal raw on the alternate screen with mouse and pastes; dropping it restores it all and clears the progress.
struct Session {
    hook: Arc<Hook>,
    progress: bool,
}

type Hook = Box<dyn Fn(&std::panic::PanicHookInfo<'_>) + Send + Sync>;

impl Session {
    fn enter(progress: bool) -> io::Result<Self> {
        let (hook, interface) = (
            Arc::new(std::panic::take_hook()),
            std::thread::current().id(),
        );
        let previous = hook.clone();
        // A panic on the interface's thread ends it; elsewhere the run ends as failed and the interface stays.
        std::panic::set_hook(Box::new(move |info| {
            if std::thread::current().id() == interface {
                restore(progress);
            }
            previous(info);
        }));
        let session = Self { hook, progress };
        enable_raw_mode()?;
        execute!(io::stdout(), EnterAlternateScreen, Hide)?;
        io::stdout().write_all(ENTER)?;
        let _ = execute!(io::stdout(), EnableBracketedPaste);
        Ok(session)
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        restore(self.progress);
        if !std::thread::panicking() {
            let hook = self.hook.clone();
            std::panic::set_hook(Box::new(move |info| hook(info)));
        }
    }
}

fn restore(progress: bool) {
    let mut out = Chrome::default().bytes(None, true, Profile::Plain);
    if progress {
        out.extend_from_slice(Progress::CLEAR);
    }
    out.extend_from_slice(LEAVE);
    let _ = io::stdout().write_all(&out);
    let _ = execute!(
        io::stdout(),
        DisableBracketedPaste,
        Show,
        LeaveAlternateScreen
    );
    let _ = disable_raw_mode();
}
