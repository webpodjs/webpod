//! Egress policy router: picks how a connection or request leaves the pod.

use core::net::Ipv4Addr;

use crate::egress::Target;

/// What kind of traffic is being routed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Protocol {
    /// Plain HTTP/1.x request (port 80 or sniffed).
    Http,
    /// TLS connection; HTTP-level routes mean "intercept (MITM) and proxy the HTTP inside".
    Tls,
    /// HTTP Upgrade to WebSocket.
    WebSocket,
    /// Any other TCP stream.
    Tcp,
    Udp,
}

/// Where traffic goes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Route {
    /// Browser `fetch()`.
    BrowserFetch,
    /// Browser `fetch()` with only CORS-safelisted request headers, so that GET, HEAD and simple
    /// POST requests need no preflight (for origins that send CORS headers but refuse
    /// preflights, like registry.npmjs.org). Custom headers (`npm-session`, `Authorization`, ...)
    /// are dropped.
    SimpleFetch,
    /// Browser `WebSocket`.
    BrowserWebSocket,
    /// HTTP through a webpod CORS proxy at this base URL.
    CorsProxy(String),
    /// Raw stream through a named relay (edge or self-hosted).
    Relay(String),
    /// Refuse.
    Deny,
}

impl Route {
    /// Routes that carry HTTP semantics (as opposed to raw streams).
    pub fn is_http_level(&self) -> bool {
        matches!(
            self,
            Route::BrowserFetch
                | Route::SimpleFetch
                | Route::BrowserWebSocket
                | Route::CorsProxy(_)
        )
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum HostMatch {
    Any,
    /// Exact name, case-insensitive.
    Exact(String),
    /// The name itself or any subdomain (`example.com` matches `a.example.com`).
    Suffix(String),
    /// IPv4 network (address, prefix length); matches IP-literal hosts.
    Cidr(Ipv4Addr, u8),
}

impl HostMatch {
    /// Parse `*`, `*.example.com`, `10.0.0.0/8` or an exact name.
    pub fn parse(s: &str) -> Self {
        let s = s.trim().to_ascii_lowercase();
        if s == "*" {
            HostMatch::Any
        } else if let Some(rest) = s.strip_prefix("*.") {
            HostMatch::Suffix(rest.to_string())
        } else if let Some((ip, len)) = parse_cidr(&s) {
            HostMatch::Cidr(ip, len)
        } else {
            HostMatch::Exact(s)
        }
    }

    fn matches(&self, host: &str) -> bool {
        match self {
            HostMatch::Any => true,
            HostMatch::Exact(n) => host.eq_ignore_ascii_case(n),
            HostMatch::Suffix(s) => {
                let h = host.to_ascii_lowercase();
                h == *s || (h.ends_with(s.as_str()) && h[..h.len() - s.len()].ends_with('.'))
            }
            HostMatch::Cidr(net, len) => match host.parse::<Ipv4Addr>() {
                Ok(ip) => {
                    let mask = u32::from(crate::config::prefix_mask(*len));
                    u32::from(ip) & mask == u32::from(*net) & mask
                }
                Err(_) => false,
            },
        }
    }
}

fn parse_cidr(s: &str) -> Option<(Ipv4Addr, u8)> {
    let (ip, len) = s.split_once('/')?;
    Some((ip.parse().ok()?, len.parse::<u8>().ok()?.min(32)))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Rule {
    pub host: HostMatch,
    /// Inclusive port range; `None` matches every port.
    pub ports: Option<(u16, u16)>,
    /// `None` matches every protocol.
    pub protocol: Option<Protocol>,
    pub route: Route,
}

/// Public package registries that answer simple requests with CORS headers but refuse or limit
/// preflights, which the package managers' own headers (`npm-session`, `Cache-Control`, ...)
/// trigger: `fetch()` without those headers needs no CORS proxy.
pub const SIMPLE_FETCH_HOSTS: &[&str] = &[
    "registry.npmjs.org",
    "registry.yarnpkg.com",
    "pypi.org",
    "files.pythonhosted.org",
];

/// First matching rule wins; otherwise the per-protocol default applies.
#[derive(Clone, Debug)]
pub struct Router {
    pub rules: Vec<Rule>,
    pub default_http: Route,
    pub default_tls: Route,
    pub default_websocket: Route,
    pub default_tcp: Route,
    pub default_udp: Route,
}

impl Default for Router {
    /// Pure-browser defaults: HTTP(S) through `fetch()`, WebSocket through the browser, raw
    /// TCP/UDP denied (needs a relay).
    fn default() -> Self {
        Self {
            rules: Vec::new(),
            default_http: Route::BrowserFetch,
            default_tls: Route::BrowserFetch,
            default_websocket: Route::BrowserWebSocket,
            default_tcp: Route::Deny,
            default_udp: Route::Deny,
        }
    }
}

impl Router {
    pub fn route(&self, target: &Target, protocol: Protocol) -> Route {
        if let Some(route) = self.explicit(target, protocol) {
            return route;
        }
        match protocol {
            Protocol::Http => self.default_http.clone(),
            Protocol::Tls => self.default_tls.clone(),
            Protocol::WebSocket => self.default_websocket.clone(),
            Protocol::Tcp => self.default_tcp.clone(),
            Protocol::Udp => self.default_udp.clone(),
        }
    }

    /// Appends [`SIMPLE_FETCH_HOSTS`] as `Route::SimpleFetch` rules for HTTP and TLS, after the
    /// rules already there (which keep precedence: a CORS proxy route for private packages).
    pub fn add_registry_rules(&mut self) {
        for host in SIMPLE_FETCH_HOSTS {
            for protocol in [Protocol::Http, Protocol::Tls] {
                self.rules.push(Rule {
                    host: HostMatch::Exact((*host).into()),
                    ports: None,
                    protocol: Some(protocol),
                    route: Route::SimpleFetch,
                });
            }
        }
    }

    /// The route of the first matching rule, ignoring the defaults.
    pub fn explicit(&self, target: &Target, protocol: Protocol) -> Option<Route> {
        self.rules
            .iter()
            .find(|rule| {
                rule.ports
                    .is_none_or(|(lo, hi)| (lo..=hi).contains(&target.port))
                    && rule.protocol.is_none_or(|p| p == protocol)
                    && rule.host.matches(&target.host)
            })
            .map(|rule| rule.route.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(host: &str, port: u16) -> Target {
        Target {
            host: host.into(),
            port,
        }
    }

    #[test]
    fn registry_rules_come_after_the_users() {
        let mut r = Router::default();
        r.rules.push(Rule {
            host: HostMatch::Exact("registry.npmjs.org".into()),
            ports: None,
            protocol: None,
            route: Route::CorsProxy("https://p.example".into()),
        });
        r.add_registry_rules();
        assert_eq!(
            r.route(&t("registry.npmjs.org", 443), Protocol::Tls),
            Route::CorsProxy("https://p.example".into())
        );
        assert_eq!(
            r.route(&t("pypi.org", 443), Protocol::Tls),
            Route::SimpleFetch
        );
        assert_eq!(
            r.route(&t("files.pythonhosted.org", 80), Protocol::Http),
            Route::SimpleFetch
        );
        assert_eq!(r.route(&t("pypi.org", 443), Protocol::Tcp), Route::Deny);
        assert_eq!(
            r.route(&t("example.com", 443), Protocol::Tls),
            Route::BrowserFetch
        );
    }

    #[test]
    fn rules_and_defaults() {
        let mut r = Router::default();
        r.rules.push(Rule {
            host: HostMatch::parse("*.pypi.org"),
            ports: None,
            protocol: None,
            route: Route::CorsProxy("https://p.example".into()),
        });
        r.rules.push(Rule {
            host: HostMatch::parse("10.0.0.0/8"),
            ports: Some((1, 65535)),
            protocol: None,
            route: Route::Deny,
        });
        r.rules.push(Rule {
            host: HostMatch::Any,
            ports: Some((22, 22)),
            protocol: Some(Protocol::Tcp),
            route: Route::Relay("edge".into()),
        });
        assert_eq!(
            r.route(&t("files.pypi.org", 443), Protocol::Tls),
            Route::CorsProxy("https://p.example".into())
        );
        assert_eq!(
            r.route(&t("pypi.org", 80), Protocol::Http),
            Route::CorsProxy("https://p.example".into())
        );
        assert_eq!(
            r.route(&t("notpypi.org", 80), Protocol::Http),
            Route::BrowserFetch
        );
        assert_eq!(r.route(&t("10.1.2.3", 80), Protocol::Http), Route::Deny);
        assert_eq!(
            r.route(&t("github.com", 22), Protocol::Tcp),
            Route::Relay("edge".into())
        );
        assert_eq!(r.route(&t("github.com", 23), Protocol::Tcp), Route::Deny);
        assert_eq!(
            r.route(&t("x", 443), Protocol::WebSocket),
            Route::BrowserWebSocket
        );
    }
}
