//! A fake OIDC provider over TLS for the sign-in tests, whose apps trust it through `SSL_CERT_FILE`.

use aws_lc_rs::{
    rand::SystemRandom,
    rsa::KeySize,
    signature::{self, EcdsaKeyPair, Ed25519KeyPair, KeyPair, RsaKeyPair},
};
use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD, URL_SAFE, URL_SAFE_NO_PAD as B64},
};
use bytes::Bytes;
use graphite_meter_proto::approval::challenge;
use graphite_meter_server::app::query;
use graphite_meter_testkit::{Identity, Scratch};
use http::{Request, Response, header};
use http_body_util::{BodyExt, Full};
use hyper::{body::Incoming, server::conn::http1, service::service_fn};
use hyper_util::rt::TokioIo;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{
        Arc, LazyLock, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::{
    net::TcpListener,
    sync::{Semaphore, mpsc, oneshot},
};
use tokio_rustls::TlsAcceptor;

pub(super) const CLIENT_ID: &str = "meter";
pub(super) const SECRET: &str = "s3cret~*";
/// What the provider changes in its answers: each `Value` merges in, where `null` removes a member.
#[derive(Default)]
pub(super) struct Twist {
    pub padded_keys: bool,
    pub metadata: Value,
    pub rsa_key: Value,
    pub key_set: Option<fn(Value) -> String>,
    pub header: Value,
    pub claims: Value,
    pub userinfo: Value,
    pub signed_userinfo: bool,
}

struct Shared {
    issuer: String,
    codes: Mutex<HashMap<String, (String, String)>>,
    twist: Mutex<Twist>,
    key_sets: AtomicUsize,
    discoveries: Semaphore,
    /// Where token and user information requests announce themselves while held.
    held: Mutex<Option<Held>>,
}

type Held = mpsc::UnboundedSender<(String, oneshot::Sender<()>)>;

/// A provider, and the CA file and empty root directory a server trusts it through.
pub(super) struct Provider {
    shared: Arc<Shared>,
    ca: String,
    empty: String,
    _scratch: Scratch,
    listener: tokio::task::JoinHandle<()>,
}

impl Drop for Provider {
    fn drop(&mut self) {
        self.listener.abort();
    }
}

impl Provider {
    /// Serves at `https://localhost:<port>` with a fresh identity until the test ends.
    pub async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let issuer = format!(
            "https://localhost:{}",
            listener.local_addr().unwrap().port()
        );
        let (scratch, identity) = (Scratch::new().unwrap(), Identity::generate().unwrap());
        let ca = scratch.file("ca.pem", &identity.ca).unwrap();
        let empty = scratch.dir("none").unwrap();
        let acceptor = TlsAcceptor::from(Arc::new(identity.server(&[])));
        let shared = Arc::new(Shared {
            issuer,
            codes: Mutex::default(),
            twist: Mutex::default(),
            key_sets: AtomicUsize::new(0),
            discoveries: Semaphore::new(0),
            held: Mutex::default(),
        });
        let serving = shared.clone();
        let listener = tokio::spawn(async move {
            loop {
                let (socket, _) = listener.accept().await.unwrap();
                let (acceptor, shared) = (acceptor.clone(), serving.clone());
                tokio::spawn(async move {
                    let Ok(socket) = acceptor.accept(socket).await else {
                        return;
                    };
                    let service = service_fn(move |request| shared.clone().answer(request));
                    let _ = http1::Builder::new()
                        .serve_connection(TokioIo::new(socket), service)
                        .await;
                });
            }
        });
        Self {
            shared,
            ca: ca.to_str().unwrap().to_owned(),
            empty: empty.to_str().unwrap().to_owned(),
            _scratch: scratch,
            listener,
        }
    }

    pub fn trust(&self) -> [(&'static str, &str); 2] {
        [("SSL_CERT_FILE", &self.ca), ("SSL_CERT_DIR", &self.empty)]
    }

    pub fn issuer(&self) -> &str {
        &self.shared.issuer
    }

    pub fn twist(&self, twist: Twist) {
        *self.shared.twist.lock().unwrap() = twist;
    }

    /// From now on holds each token and user information answer until the test releases it.
    pub fn hold(&self) -> mpsc::UnboundedReceiver<(String, oneshot::Sender<()>)> {
        let (announce, held) = mpsc::unbounded_channel();
        *self.shared.held.lock().unwrap() = Some(announce);
        held
    }

    pub async fn wait_for_discoveries(&self, count: u32) {
        self.shared
            .discoveries
            .acquire_many(count)
            .await
            .unwrap()
            .forget();
    }

    pub fn key_sets(&self) -> usize {
        self.shared.key_sets.load(Ordering::Relaxed)
    }

    /// Signs in at the sign-in URL `location` sent the browser to, returning the callback's code and state.
    pub fn authorize(&self, location: &str) -> (String, String) {
        let (endpoint, query) = location.split_once('?').unwrap();
        assert_eq!(endpoint, format!("{}/authorize", self.shared.issuer));
        let fields: HashMap<_, _> = query::form(query).unwrap().into_iter().collect();
        assert_eq!(fields.len(), 8);
        assert_eq!(fields["client_id"], CLIENT_ID);
        assert_eq!(fields["code_challenge_method"], "S256");
        assert_eq!(
            fields["redirect_uri"],
            "https://meter.example/auth/oidc/callback"
        );
        assert_eq!(
            (fields["response_type"].as_str(), fields["scope"].as_str()),
            ("code", "openid profile groups")
        );
        let code = format!("code-{}", fields["state"]);
        let bound = (fields["code_challenge"].clone(), fields["nonce"].clone());
        self.shared
            .codes
            .lock()
            .unwrap()
            .insert(code.clone(), bound);
        (code, fields["state"].clone())
    }
}

impl Shared {
    async fn answer(
        self: Arc<Self>,
        request: Request<Incoming>,
    ) -> Result<Response<Full<Bytes>>, http::Error> {
        let (head, body) = request.into_parts();
        let body = body.collect().await.unwrap().to_bytes();
        let agent = head.headers[header::USER_AGENT].to_str().unwrap();
        assert!(agent.starts_with("graphite-meter/"), "{agent}");
        let held = self.held.lock().unwrap().clone();
        if let Some(held) = held.filter(|_| matches!(head.uri.path(), "/token" | "/userinfo")) {
            let (release, released) = oneshot::channel();
            held.send((head.uri.path().to_owned(), release)).unwrap();
            let _ = released.await;
        }
        let issuer = &self.issuer;
        if head.uri.path() == "/.well-known/openid-configuration" {
            self.discoveries.add_permits(1);
        }
        let (status, document) = match head.uri.path() {
            "/.well-known/openid-configuration" => (
                200,
                merge(
                    json!({
                        "issuer": issuer,
                        "authorization_endpoint": format!("{issuer}/authorize"),
                        "token_endpoint": format!("{issuer}/token"),
                        "userinfo_endpoint": format!("{issuer}/userinfo"),
                        "jwks_uri": format!("{issuer}/jwks"),
                        "id_token_signing_alg_values_supported":
                            ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "EdDSA", "HS256"],
                        "authorization_response_iss_parameter_supported": true,
                    }),
                    &self.twist.lock().unwrap().metadata,
                ),
            ),
            "/jwks" => {
                assert_eq!(head.headers[header::CACHE_CONTROL], "no-cache");
                self.key_sets.fetch_add(1, Ordering::Relaxed);
                let twist = self.twist.lock().unwrap();
                let mut keys = KEYS.jwks(twist.padded_keys);
                keys["keys"][0] = merge(keys["keys"][0].take(), &twist.rsa_key);
                if let Some(rewrite) = twist.key_set {
                    return answered(200, "application/json", rewrite(keys));
                }
                (200, keys)
            }
            "/token" => self.token(&head.headers, &body),
            "/userinfo" => {
                assert_eq!(head.headers[header::AUTHORIZATION], "Bearer access");
                let twist = self.twist.lock().unwrap();
                let info =
                    json!({"sub": "operator", "name": "Example Operator", "groups": ["operators"]});
                if twist.signed_userinfo {
                    let claims = merge(json!({"iss": issuer, "aud": CLIENT_ID}), &info);
                    let token = KEYS.sign(
                        &json!({"alg": "ES256", "kid": "p256"}),
                        &merge(claims, &twist.userinfo),
                    );
                    return answered(200, "application/jwt", token);
                }
                (200, merge(info, &twist.userinfo))
            }
            path => panic!("unexpected provider request {path}"),
        };
        answered(status, "application/json", document.to_string())
    }

    /// The code exchange: the client's secret, the redirect URI and the verifier of the code's PKCE challenge.
    fn token(&self, headers: &http::HeaderMap, body: &[u8]) -> (u16, Value) {
        let basic = format!("Basic {}", STANDARD.encode("meter:s3cret~%2A"));
        assert_eq!(headers[header::AUTHORIZATION], basic);
        let form = query::form(std::str::from_utf8(body).unwrap()).unwrap();
        let form: HashMap<_, _> = form.into_iter().collect();
        assert_eq!(form.len(), 4);
        assert_eq!(form["grant_type"], "authorization_code");
        assert_eq!(
            form["redirect_uri"],
            "https://meter.example/auth/oidc/callback"
        );
        let bound = self.codes.lock().unwrap().remove(&form["code"]);
        let verified = bound
            .filter(|(code_challenge, _)| *code_challenge == challenge(&form["code_verifier"]));
        let Some((_, nonce)) = verified else {
            return (400, json!({"error": "invalid_grant"}));
        };
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let twist = self.twist.lock().unwrap();
        let header = merge(
            json!({"alg": "ES256", "kid": "p256", "typ": "JWT"}),
            &twist.header,
        );
        let alg = header["alg"].as_str().unwrap_or_default();
        let hash = match alg {
            "EdDSA" => &aws_lc_rs::digest::SHA512,
            _ => &aws_lc_rs::digest::SHA256,
        };
        let digest = aws_lc_rs::digest::digest(hash, b"access");
        let at_hash = B64.encode(&digest.as_ref()[..digest.as_ref().len() / 2]);
        let claims = json!({"iss": self.issuer, "aud": CLIENT_ID, "sub": "operator", "iat": now, "exp": now + 300,
            "nonce": nonce, "at_hash": at_hash});
        let id_token = KEYS.sign(&header, &merge(claims, &twist.claims));
        (
            200,
            json!({"access_token": "access", "token_type": "Bearer", "id_token": id_token}),
        )
    }
}

fn answered(status: u16, media: &str, body: String) -> Result<Response<Full<Bytes>>, http::Error> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, media)
        .body(Full::new(Bytes::from(body)))
}

fn merge(mut value: Value, twist: &Value) -> Value {
    for (name, member) in twist.as_object().into_iter().flatten() {
        match member {
            Value::Null => value.as_object_mut().unwrap().remove(name),
            member => value
                .as_object_mut()
                .unwrap()
                .insert(name.clone(), member.clone()),
        };
    }
    value
}

/// The provider's signing keys; `stranger` signs with a P-256 key its key set leaves out.
struct Signers {
    rsa: RsaKeyPair,
    p256: EcdsaKeyPair,
    ed: Ed25519KeyPair,
    stranger: EcdsaKeyPair,
    random: SystemRandom,
}

static KEYS: LazyLock<Signers> = LazyLock::new(|| {
    let ec = || EcdsaKeyPair::generate(&signature::ECDSA_P256_SHA256_FIXED_SIGNING).unwrap();
    Signers {
        rsa: RsaKeyPair::generate(KeySize::Rsa2048).unwrap(),
        p256: ec(),
        ed: Ed25519KeyPair::generate().unwrap(),
        stranger: ec(),
        random: SystemRandom::new(),
    }
});

impl Signers {
    fn jwks(&self, padded: bool) -> Value {
        let public = self.rsa.public_key();
        let modulus = public.modulus().big_endian_without_leading_zero();
        let exponent = public.exponent().big_endian_without_leading_zero();
        let encoding = if padded { URL_SAFE } else { B64 };
        let point = self.p256.public_key().as_ref();
        let x = encoding.encode(&point[1..33]);
        let y = encoding.encode(&point[33..]);
        let ed = encoding.encode(self.ed.public_key().as_ref());
        json!({"keys": [
            {"kty": "RSA", "kid": "rsa", "use": "sig", "n": encoding.encode([&[0], modulus].concat()), "e": encoding.encode(exponent)},
            {"kty": "EC", "crv": "P-256", "kid": "p256", "x": x, "y": y},
            {"kty": "OKP", "crv": "Ed25519", "kid": "ed", "x": ed},
            {"kty": "EC", "crv": "P-256", "kid": "encrypting", "use": "enc", "x": "AA", "y": "AA"},
        ]})
    }

    /// A compact JWS of `claims` signed as `header` names; `none` and unknown algorithms sign nothing.
    fn sign(&self, header: &Value, claims: &Value) -> String {
        let message = format!(
            "{}.{}",
            B64.encode(header.to_string()),
            B64.encode(claims.to_string())
        );
        let rsa = |padding: &'static dyn signature::RsaEncoding| {
            let mut signature = vec![0; self.rsa.public_modulus_len()];
            self.rsa
                .sign(padding, &self.random, message.as_bytes(), &mut signature)
                .unwrap();
            signature
        };
        let ec = |key: &EcdsaKeyPair| {
            key.sign(&self.random, message.as_bytes())
                .unwrap()
                .as_ref()
                .to_vec()
        };
        let signature = match (
            header["alg"].as_str().unwrap_or_default(),
            header["kid"].as_str(),
        ) {
            (_, Some("stranger")) => ec(&self.stranger),
            ("RS256", _) => rsa(&signature::RSA_PKCS1_SHA256),
            ("PS256", _) => rsa(&signature::RSA_PSS_SHA256),
            ("ES256", _) => ec(&self.p256),
            ("EdDSA", _) => self.ed.sign(message.as_bytes()).as_ref().to_vec(),
            ("HS256", _) => {
                let key =
                    aws_lc_rs::hmac::Key::new(aws_lc_rs::hmac::HMAC_SHA256, SECRET.as_bytes());
                aws_lc_rs::hmac::sign(&key, message.as_bytes())
                    .as_ref()
                    .to_vec()
            }
            _ => Vec::new(),
        };
        format!("{message}.{}", B64.encode(signature))
    }
}
