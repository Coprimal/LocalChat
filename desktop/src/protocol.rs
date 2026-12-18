//! JSON lines the server prints on stdout in app mode (`LOCALCHAT_APP=1`, see server/cli.ts).

use serde::Deserialize;

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Urls {
    pub local: String,
    pub lan: String,
    #[allow(dead_code)] // part of the wire format; the tray shows `lan` only
    pub ips: Vec<String>,
    pub admin: String,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "event", rename_all = "lowercase")]
pub enum ServerEvent {
    Ready {
        #[allow(dead_code)] // part of the wire format; already inside the URLs
        port: u16,
        #[allow(dead_code)] // part of the wire format; already inside the URLs
        name: String,
        urls: Urls,
        version: String,
    },
    Clients {
        count: usize,
    },
    /// The admin asked (on a page at localhost) to apply the downloaded update now.
    #[serde(rename = "apply-update")]
    ApplyUpdate,
}

/// `None` for the banner, the QR code and any line that is not a known event.
pub fn parse_line(line: &str) -> Option<ServerEvent> {
    serde_json::from_str(line.trim()).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_server_lines() {
        let ready = r#"{"event":"ready","port":8080,"name":"chat","urls":{"local":"http://localhost:8080","lan":"http://chat.local:8080","ips":["http://192.168.1.5:8080"],"admin":"http://localhost:8080/admin"},"version":"1.0.7"}"#;
        assert_eq!(
            parse_line(ready),
            Some(ServerEvent::Ready {
                port: 8080,
                name: "chat".into(),
                urls: Urls {
                    local: "http://localhost:8080".into(),
                    lan: "http://chat.local:8080".into(),
                    ips: vec!["http://192.168.1.5:8080".into()],
                    admin: "http://localhost:8080/admin".into(),
                },
                version: "1.0.7".into(),
            })
        );
        assert_eq!(
            parse_line(r#"{"event":"clients","count":1}"#),
            Some(ServerEvent::Clients { count: 1 })
        );
        assert_eq!(
            parse_line(r#"{"event":"apply-update"}"#),
            Some(ServerEvent::ApplyUpdate)
        );
    }

    #[test]
    fn ignores_other_lines() {
        for line in [
            "",
            "LocalChat is running.",
            "  This machine:   http://localhost:8080",
            "▄▄▄▄▄▄▄ ▄ ▄▄ ▄▄▄▄▄▄▄",
            "{",
            "[1,2]",
            r#"{"event":"bye"}"#,
            r#"{"event":"clients"}"#,
            r#"{"event":"clients","count":-1}"#,
            r#"{"count":1}"#,
        ] {
            assert_eq!(parse_line(line), None, "{line:?}");
        }
    }
}
