//! The settings table: one row per setting drives its environment variable, its flag and its usage line.

use super::{ListenerKind, catalog};
use graphite_meter_proto::{
    catalog::ServerCatalog,
    discovery::DEFAULT_STAGE_LIMIT,
    duration,
    flag::{self, Flag, Parsed},
    text::quote,
};
use ipnet::IpNet;
use std::{collections::BTreeSet, ffi::OsString, io::Write, time::Duration};

/// The native endpoints discovery advertises: `all` or the named ones, `none` being the empty set.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Advertised {
    All,
    Only(BTreeSet<ListenerKind>),
}

/// `GM_TRUSTED_PROXIES`: CIDRs whose peers may name their client.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(super) struct TrustedProxies(pub Vec<IpNet>);

/// A setting's value type: how trimmed text sets it and how a usage line shows it.
trait Value {
    fn set(&mut self, text: &str) -> Result<(), String>;

    fn show(&self) -> String;
}

impl Value for String {
    fn set(&mut self, text: &str) -> Result<(), String> {
        text.clone_into(self);
        Ok(())
    }

    fn show(&self) -> String {
        self.clone()
    }
}

impl Value for Vec<String> {
    fn set(&mut self, text: &str) -> Result<(), String> {
        *self = split_list(text);
        Ok(())
    }

    fn show(&self) -> String {
        self.join(",")
    }
}

impl Value for usize {
    /// A negative number reads as zero, which validation refuses by name.
    fn set(&mut self, text: &str) -> Result<(), String> {
        if !text.is_empty() {
            let number: i64 = text.parse().map_err(|_| "must be an integer")?;
            *self = usize::try_from(number).unwrap_or(0);
        }
        Ok(())
    }

    fn show(&self) -> String {
        match self {
            0 => String::new(),
            number => number.to_string(),
        }
    }
}

impl Value for bool {
    fn set(&mut self, text: &str) -> Result<(), String> {
        if !text.is_empty() {
            *self = flag::parse_bool(text)?;
        }
        Ok(())
    }

    fn show(&self) -> String {
        self.to_string()
    }
}

impl Value for Duration {
    fn set(&mut self, text: &str) -> Result<(), String> {
        if !text.is_empty() {
            *self = duration::parse(text)?;
        }
        Ok(())
    }

    fn show(&self) -> String {
        if self.is_zero() {
            String::new()
        } else {
            duration::format(*self)
        }
    }
}

impl Value for Advertised {
    fn set(&mut self, text: &str) -> Result<(), String> {
        *self = match text {
            "" => return Ok(()),
            "all" => Self::All,
            "none" => Self::Only(BTreeSet::new()),
            names => Self::Only(
                split_list(names)
                    .iter()
                    .map(|name| {
                        ListenerKind::find_by(ListenerKind::name, name)
                            .ok_or_else(|| format!("unknown endpoint {name:?}"))
                    })
                    .collect::<Result<_, _>>()?,
            ),
        };
        Ok(())
    }

    fn show(&self) -> String {
        match self {
            Self::All => "all".into(),
            Self::Only(kinds) if kinds.is_empty() => "none".into(),
            Self::Only(kinds) => {
                let mut names: Vec<_> = kinds.iter().map(|kind| kind.name()).collect();
                names.sort_unstable();
                names.join(",")
            }
        }
    }
}

impl Value for TrustedProxies {
    fn set(&mut self, text: &str) -> Result<(), String> {
        self.0 = split_list(text)
            .iter()
            .map(|cidr| {
                let prefix =
                    prefix(cidr).map_err(|error| format!("{cidr:?} is not a CIDR: {error}"))?;
                match prefix.prefix_len() {
                    0 => Err(format!(
                        "{cidr:?} trusts every address; list only the proxy's own CIDR"
                    )),
                    _ => Ok(prefix.trunc()),
                }
            })
            .collect::<Result<_, _>>()?;
        Ok(())
    }

    fn show(&self) -> String {
        String::new()
    }
}

/// A CIDR without a sign or leading zero in its prefix length.
fn prefix(cidr: &str) -> Result<IpNet, String> {
    let (address, bits) = cidr
        .rsplit_once('/')
        .ok_or("the prefix length after '/' is missing")?;
    let address = address
        .parse()
        .map_err(|_| format!("{address:?} is not an IP address"))?;
    let canonical = bits.len() == 1 || bits.starts_with(|c: char| matches!(c, '1'..='9'));
    let bits = Some(bits)
        .filter(|bits| canonical && bits.bytes().all(|byte| byte.is_ascii_digit()))
        .and_then(|bits| bits.parse::<u8>().ok())
        .ok_or_else(|| format!("prefix length {bits:?} is not a number without leading zeros"))?;
    IpNet::new(address, bits)
        .map_err(|_| format!("prefix length {bits} is too long for the address"))
}

fn split_list(text: &str) -> Vec<String> {
    text.split(',')
        .map(str::trim)
        .filter(|entry| !entry.is_empty())
        .map(str::to_owned)
        .collect()
}

const STAGE_MARGIN: Duration = Duration::from_mins(1);

/// Declares `Settings`, its defaults and `SETTINGS` from one row per setting; an environment-only secret has no flag.
macro_rules! settings {
    ($($field:ident: $type:ty = $default:expr, $env:literal, $flag:literal, $placeholder:expr, $usage:literal;)+) => {
        pub(super) struct Settings {
            $(pub $field: $type,)+
            pub catalog: ServerCatalog,
            /// The variables set to a value by the environment or a flag; an empty value leaves the default.
            pub given: BTreeSet<&'static str>,
        }

        impl Default for Settings {
            fn default() -> Self {
                Self { $($field: $default,)+ catalog: ServerCatalog::singleton(), given: BTreeSet::new() }
            }
        }

        const SETTINGS: &[Flag<Settings>] = &[$(Flag {
            name: $flag,
            value: $placeholder,
            usage: $usage,
            env: Some($env),
            set: |settings, text| {
                if !text.trim().is_empty() {
                    settings.given.insert($env);
                }
                Value::set(&mut settings.$field, text.trim())
            },
            show: |settings| Value::show(&settings.$field),
        }),+];
    };
}

settings! {
    h1_addr: String = ":7246".into(), "GM_H1_ADDR", "h1-addr", "address", "Clear HTTP/1.1 listen address";
    h1_tls_addr: String = String::new(), "GM_H1_TLS_ADDR", "h1-tls-addr", "address",
        "HTTPS HTTP/1.1 listen address; empty disables it";
    h2_addr: String = String::new(), "GM_H2_ADDR", "h2-addr", "address", "HTTP/2 TLS listen address; empty disables it";
    h3_addr: String = String::new(), "GM_H3_ADDR", "h3-addr", "address",
        "HTTP/3 UDP and bootstrap TCP listen address; empty disables it";
    tcp_congestion: String = String::new(), "GM_TCP_CONGESTION", "tcp-congestion", "name",
        "Linux TCP congestion control for server connections (empty uses host policy)";
    tls_cert: String = String::new(), "GM_TLS_CERT", "tls-cert", "path", "TLS certificate PEM path";
    tls_key: String = String::new(), "GM_TLS_KEY", "tls-key", "path", "TLS private key PEM path";
    h1_public_origin: String = String::new(), "GM_H1_PUBLIC_ORIGIN", "h1-public-origin", "origin",
        "Public origin of the native clear HTTP/1.1 listener";
    h1_tls_public_origin: String = String::new(), "GM_H1_TLS_PUBLIC_ORIGIN", "h1-tls-public-origin", "origin",
        "Public origin of the native HTTPS HTTP/1.1 listener";
    h2_public_origin: String = String::new(), "GM_H2_PUBLIC_ORIGIN", "h2-public-origin", "origin",
        "Public origin of the native HTTP/2 listener";
    h3_public_origin: String = String::new(), "GM_H3_PUBLIC_ORIGIN", "h3-public-origin", "origin",
        "Public origin of the native HTTP/3 listener";
    advertised: Advertised = Advertised::All, "GM_ADVERTISED_NATIVE_ENDPOINTS", "advertised-native-endpoints", "names",
        "all, none, or comma-separated http1-clear, http1-tls, http2, http3";
    public_origins: Vec<String> = Vec::new(), "GM_PUBLIC_ORIGINS", "public-origins", "origins",
        "Comma-separated negotiated origins providing throughput and latency";
    public_throughput_origins: Vec<String> = Vec::new(), "GM_PUBLIC_THROUGHPUT_ORIGINS", "public-throughput-origins",
        "origins", "Comma-separated negotiated throughput origins";
    public_latency_origins: Vec<String> = Vec::new(), "GM_PUBLIC_LATENCY_ORIGINS", "public-latency-origins", "origins",
        "Comma-separated WebSocket latency origins";
    name: String = "graphite-meter".into(), "GM_SERVER_NAME", "name", "name", "Server name advertised in /preflight";
    location: String = String::new(), "GM_SERVER_LOCATION", "location", "location", "Server location label";
    result_history_default: bool = false, "GM_RESULT_HISTORY_DEFAULT", "result-history-default", "",
        "Save completed browser results on this device by default";
    verbose: bool = false, "GM_VERBOSE", "verbose", "",
        "Log throughput every second, admission counters every 30s and sign-in debug lines";
    max_active_measurements: usize = 256, "GM_MAX_ACTIVE_MEASUREMENTS", "max-active-measurements", "number",
        "Measurements running at once: downloads, uploads, latency connections and WebTransport sessions";
    max_active_measurements_per_client: usize = 32, "GM_MAX_ACTIVE_MEASUREMENTS_PER_CLIENT",
        "max-active-measurements-per-client", "number", "Measurements running at once per client";
    max_active_sessions: usize = 64, "GM_MAX_ACTIVE_SESSIONS", "max-active-sessions", "number",
        "WebTransport sessions running at once, which also count as measurements";
    max_sessions_per_client: usize = 8, "GM_MAX_SESSIONS_PER_CLIENT", "max-sessions-per-client", "number",
        "WebTransport sessions running at once per client";
    max_buffer_bytes: usize = 8 << 30, "GM_MAX_BUFFER_BYTES", "max-buffer-bytes", "bytes",
        "Bytes of connection buffers shared by QUIC and HTTP/2";
    max_connections: usize = 4096, "GM_MAX_CONNECTIONS", "max-connections", "number",
        "TCP and QUIC connections open at once";
    max_connections_per_client: usize = 64, "GM_MAX_CONNECTIONS_PER_CLIENT", "max-connections-per-client", "number",
        "Connections open at once per direct client";
    max_operation_duration: Duration = DEFAULT_STAGE_LIMIT.saturating_add(STAGE_MARGIN), "GM_MAX_OPERATION_DURATION",
        "max-operation-duration", "duration",
        "Longest HTTP download or upload and longest latency connection; unset, at least the stage limit plus 1m";
    max_session_duration: Duration = Duration::from_hours(2), "GM_MAX_SESSION_DURATION",
        "max-session-duration", "duration",
        "Longest WebTransport download or upload session; unset, at least the operation lifetime";
    max_stage_duration: Duration = DEFAULT_STAGE_LIMIT, "GM_MAX_STAGE_DURATION", "max-stage-duration", "duration",
        "Longest stage clients may plan, 1s to 24h";
    trusted_proxies: TrustedProxies = TrustedProxies::default(), "GM_TRUSTED_PROXIES", "", "", "";
    auth_mode: String = "off".into(), "GM_AUTH_MODE", "auth-mode", "mode",
        "Authentication mode: off, password, oidc, or hybrid";
    auth_public_url: String = String::new(), "GM_AUTH_PUBLIC_URL", "auth-public-url", "origin",
        "Canonical HTTPS UI origin";
    auth_password_hash: String = String::new(), "GM_AUTH_PASSWORD_HASH", "", "", "";
    auth_password_hash_file: String = String::new(), "GM_AUTH_PASSWORD_HASH_FILE", "auth-password-hash-file", "file",
        "File containing the operator Argon2id PHC hash";
    auth_oidc_issuer: String = String::new(), "GM_AUTH_OIDC_ISSUER", "auth-oidc-issuer", "url", "OIDC issuer URL";
    auth_oidc_client_id: String = String::new(), "GM_AUTH_OIDC_CLIENT_ID", "auth-oidc-client-id", "id",
        "OIDC client ID";
    auth_oidc_client_secret: String = String::new(), "GM_AUTH_OIDC_CLIENT_SECRET", "", "", "";
    auth_oidc_client_secret_file: String = String::new(), "GM_AUTH_OIDC_CLIENT_SECRET_FILE",
        "auth-oidc-client-secret-file", "file", "File containing the OIDC client secret";
    auth_oidc_allowed_groups: Vec<String> = Vec::new(), "GM_AUTH_OIDC_ALLOWED_GROUPS", "auth-oidc-allowed-groups",
        "groups", "Comma-separated case-sensitive OIDC groups";
    auth_oidc_provider_name: String = "Authelia".into(), "GM_AUTH_OIDC_PROVIDER_NAME", "auth-oidc-provider-name",
        "label", "OIDC provider label";
}

/// Loads the environment, then the flags; `None` when usage was asked; argument errors go to `usage` before env errors.
pub(super) fn load(
    env: &dyn Fn(&str) -> Option<OsString>,
    args: impl IntoIterator<Item = OsString>,
    usage: &mut dyn Write,
) -> Result<Option<Settings>, String> {
    let mut settings = Settings::default();
    let from_env = settings.load_env(env);
    let refused = match flag::parse(SETTINGS, &mut settings, args) {
        Ok(Parsed::Help) => {
            let _ = write_usage(usage);
            return Ok(None);
        }
        Ok(Parsed::Arguments(rest)) => rest
            .first()
            .map(|stray| format!("unexpected argument {}", quote(&stray.to_string_lossy()))),
        Err(error) => Some(error),
    };
    if let Some(error) = refused {
        let _ = writeln!(usage, "{error}").and_then(|()| write_usage(usage));
        return Err(error);
    }
    from_env?;
    settings.cover_stage_limit();
    Ok(Some(settings))
}

impl Settings {
    /// Applies each variable present, stopping at the first refused one, then loads the catalog.
    fn load_env(&mut self, env: &dyn Fn(&str) -> Option<OsString>) -> Result<(), String> {
        let text = |name: &str| match env(name) {
            Some(value) => value
                .into_string()
                .map(Some)
                .map_err(|_| format!("{name}: must be UTF-8")),
            None => Ok(None),
        };
        for setting in SETTINGS {
            let env = setting.env.expect("every setting has a variable");
            if let Some(value) = text(env)? {
                (setting.set)(self, &value).map_err(|error| format!("{env}: {error}"))?;
            }
        }
        self.catalog = catalog::load(text("GM_SERVER_CATALOG")?, text("GM_SERVER_CATALOG_FILE")?)?;
        Ok(())
    }

    /// Lifetimes left unset grow to cover the stage limit plus a minute, and a session at least an operation.
    fn cover_stage_limit(&mut self) {
        if !self.given.contains("GM_MAX_OPERATION_DURATION") {
            let covering = self.max_stage_duration.saturating_add(STAGE_MARGIN);
            self.max_operation_duration = self.max_operation_duration.max(covering);
        }
        if !self.given.contains("GM_MAX_SESSION_DURATION") {
            self.max_session_duration = self.max_session_duration.max(self.max_operation_duration);
        }
    }

    pub fn auth_given(&self) -> bool {
        self.given
            .iter()
            .any(|env| env.starts_with("GM_AUTH_") && *env != "GM_AUTH_MODE")
    }
}

fn write_usage(usage: &mut dyn Write) -> std::io::Result<()> {
    const COMMANDS: &str = "Usage: graphite-meter-server [options]
       graphite-meter-server <command>

Commands:
  version, --version  Print the version
  hash-password       Read a password twice on stdin and print its Argon2id hash
  healthcheck         Exit 0 when this configuration's clear listener answers /probe within 2 s
  --legal             Print the reviewed project and dependency notices

Options:
";
    const ENVIRONMENT: &str = "
Environment only:
  GM_TRUSTED_PROXIES                 Proxy CIDRs allowed to supply X-Real-IP, X-Forwarded-Proto and X-Forwarded-Host
  GM_AUTH_PASSWORD_HASH              Inline operator Argon2id PHC hash; prefer the file
  GM_AUTH_OIDC_CLIENT_SECRET         Inline OIDC client secret; prefer the file
  GM_SERVER_CATALOG                  Server catalog JSON
  GM_SERVER_CATALOG_FILE             Absolute path of a server catalog JSON file
  TZ                                 Time zone name for log times, such as Europe/Berlin (default: UTC)
  HTTPS_PROXY, HTTP_PROXY, NO_PROXY  Proxy for OIDC requests
  SSL_CERT_FILE, SSL_CERT_DIR        CA roots for OIDC requests (default: the system's)
  TOKIO_WORKER_THREADS               Override runtime and transfer worker counts (default: up to 2 runtime + 1 transfer per CPU)
";
    write!(
        usage,
        "{COMMANDS}{}{ENVIRONMENT}",
        flag::options(SETTINGS, &Settings::default())
    )
}

#[cfg(test)]
mod tests {
    #[test]
    fn usage_names_every_variable_without_a_flag() {
        let mut usage = Vec::new();
        super::write_usage(&mut usage).unwrap();
        let usage = String::from_utf8(usage).unwrap();
        for flag in super::SETTINGS.iter().filter(|flag| flag.name.is_empty()) {
            let env = flag.env.unwrap();
            assert!(usage.contains(&format!("\n  {env} ")), "{env}");
        }
    }
}
