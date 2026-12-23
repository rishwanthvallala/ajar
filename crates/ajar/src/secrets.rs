//! Finding the things you did not mean to hand over.
//!
//! A `.env` with production keys sits in the same folder as the code, and
//! sharing that folder shares it. Cheap to detect, expensive to leak.
//!
//! **This is a warning, not a boundary.** A guest has a shell, and the sandbox
//! around it lets it read the folder that is shared — keeping a file out of the
//! tree stops it being opened by accident, not read on purpose. Saying
//! otherwise would be worse than saying nothing.
//!
//! And the other half of the same question: what the host's environment holds
//! that a guest's shell should not have ([`withheld_env`]).

use std::path::Path;

use crate::workspace::open::read_up_to;
use crate::workspace::Filter;

/// Files bigger than this are not scanned. Credentials are small; a large
/// file is a build artefact or a dataset, and scanning it costs more than it
/// finds.
const MAX_SCAN_BYTES: u64 = 256 * 1024;

/// Stop after this many findings. The point is to make someone look, and a
/// list of two hundred does the opposite.
const MAX_FINDINGS: usize = 20;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Finding {
    pub path: String,
    pub reason: &'static str,
}

/// Filenames that are credentials by convention.
fn by_name(name: &str) -> Option<&'static str> {
    let lower = name.to_ascii_lowercase();
    // `.env.example` and friends are meant to be shared — they are the
    // template, not the secret.
    if lower.starts_with(".env") {
        let is_template = lower.contains("example")
            || lower.contains("sample")
            || lower.contains("template")
            || lower.ends_with(".dist");
        return (!is_template).then_some("environment file");
    }
    if lower.ends_with(".pem") || lower.ends_with(".p12") || lower.ends_with(".pfx") {
        return Some("certificate or key");
    }
    if lower.ends_with(".key") && !lower.ends_with("public.key") {
        return Some("private key");
    }
    match lower.as_str() {
        "id_rsa" | "id_dsa" | "id_ecdsa" | "id_ed25519" => Some("ssh private key"),
        ".netrc" | "_netrc" => Some("stored logins"),
        ".npmrc" | ".pypirc" => Some("registry credentials"),
        "credentials" => Some("credentials file"),
        "terraform.tfvars" => Some("terraform variables"),
        "service-account.json" | "serviceaccount.json" => Some("service account key"),
        _ => None,
    }
}

/// Distinctive credential shapes. Deliberately narrow — a scanner that cries
/// wolf gets ignored, and being ignored is the only real failure mode here.
fn by_content(bytes: &[u8]) -> Option<&'static str> {
    let text = std::str::from_utf8(bytes).ok()?;
    if text.contains("-----BEGIN") && text.contains("PRIVATE KEY-----") {
        return Some("private key");
    }
    for line in text.lines().take(2000) {
        if let Some(reason) = scan_line(line) {
            return Some(reason);
        }
    }
    None
}

fn scan_line(line: &str) -> Option<&'static str> {
    // AWS access key ids: AKIA or ASIA then 16 upper-alphanumerics.
    if let Some(i) = line.find("AKIA").or_else(|| line.find("ASIA")) {
        let rest = &line[i + 4..];
        if rest.len() >= 16
            && rest
                .chars()
                .take(16)
                .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
        {
            return Some("aws access key");
        }
    }
    // GitHub tokens: ghp_, gho_, ghu_, ghs_, ghr_ then 36+ chars.
    for prefix in ["ghp_", "gho_", "ghu_", "ghs_", "ghr_"] {
        if let Some(i) = line.find(prefix) {
            let rest = &line[i + 4..];
            if rest.len() >= 36 && rest.chars().take(36).all(|c| c.is_ascii_alphanumeric()) {
                return Some("github token");
            }
        }
    }
    // Slack tokens.
    for prefix in ["xoxb-", "xoxp-", "xoxa-", "xoxr-", "xoxs-"] {
        if line.contains(prefix) {
            return Some("slack token");
        }
    }
    if line.contains("sk-ant-api") || line.contains("sk-proj-") {
        return Some("api key");
    }
    None
}

/// Walk the shared folder looking for credentials. Uses the same filter as
/// the tree, so it never wanders into dependencies.
pub fn scan(root: &Path, filter: &Filter) -> Vec<Finding> {
    let mut findings = Vec::new();
    let walker = ignore::WalkBuilder::new(root)
        .hidden(false)
        .git_ignore(true)
        .follow_links(false)
        .build();

    for dirent in walker.flatten() {
        if findings.len() >= MAX_FINDINGS {
            break;
        }
        let path = dirent.path();
        let is_dir = dirent.file_type().is_some_and(|t| t.is_dir());
        if is_dir || filter.is_ignored(path, is_dir) {
            continue;
        }
        let Some(rel) = filter.relative(path) else {
            continue;
        };
        let name = path.file_name().map(|n| n.to_string_lossy().into_owned());

        if let Some(reason) = name.as_deref().and_then(by_name) {
            findings.push(Finding { path: rel, reason });
            continue;
        }

        let Ok(file) = filter.open_shared(&rel) else {
            continue;
        };
        if !file.metadata().is_ok_and(|m| m.len() <= MAX_SCAN_BYTES) {
            continue;
        }
        if let Ok((bytes, false)) = read_up_to(file, MAX_SCAN_BYTES as usize) {
            if let Some(reason) = by_content(&bytes) {
                findings.push(Finding { path: rel, reason });
            }
        }
    }
    findings.sort_by(|a, b| a.path.cmp(&b.path));
    findings
}

/// Environment variables a guest's shell does not inherit, by name.
///
/// A guest is given the host's toolchain, and a toolchain is configured through
/// the environment, so the environment is passed on — minus what would let a
/// guest act *as* the host: tokens and keys by name, a password embedded in a
/// URL, and the variables that point at agents holding keys. Until this existed
/// every pty inherited all of it, and `env` was the whole attack.
///
/// Over-matching costs a guest a variable they can ask for; under-matching
/// hands over a credential. So this errs wide, and the host is told every name
/// it withheld.
pub fn withheld_env() -> Vec<String> {
    let mut names: Vec<String> = std::env::vars_os()
        .filter_map(|(name, value)| {
            let name = name.into_string().ok()?;
            withhold(&name, &value.to_string_lossy()).then_some(name)
        })
        .filter(|name| name != LEFT)
        .collect();
    if let Ok(left) = std::env::var(LEFT) {
        names.extend(left.split('=').map(str::to_string));
    }
    names.sort();
    names.dedup();
    names
}

/// Names left behind by [`leave_behind`], for the agent it became.
pub const LEFT: &str = "AJAR_WITHHELD";

/// Start this process over without the credentials in its environment.
///
/// Withheld from the shells, they were still in the agent's own environment,
/// which the system shows to any process of the same user: on macOS through a
/// call no sandbox rule refuses. `env_remove` does not take them out of there,
/// it only forgets them; becoming the same program again, without them, does.
/// The names go with it, to be told to the host.
///
/// What only leads somewhere — `SSH_AUTH_SOCK`, `TMUX` — stays, since the
/// sandbox is built from it. It returns only when there was nothing to leave,
/// or when it could not be done.
#[cfg(unix)]
pub fn leave_behind() -> std::io::Result<()> {
    use std::os::unix::process::CommandExt;
    let names: Vec<String> = std::env::vars_os()
        .filter_map(|(name, value)| {
            let name = name.into_string().ok()?;
            // The agent's own setting, which it reads after this.
            (name != "AJAR_RELAY" && secret(&name, &value.to_string_lossy())).then_some(name)
        })
        .collect();
    if names.is_empty() {
        return Ok(());
    }
    let mut args = std::env::args_os();
    let mut again = std::process::Command::new(std::env::current_exe()?);
    if let Some(called) = args.next() {
        again.arg0(called);
    }
    for name in &names {
        again.env_remove(name);
    }
    // No name has a `=` in it.
    again.env(LEFT, names.join("="));
    Err(again.args(args).exec())
}

fn withhold(name: &str, value: &str) -> bool {
    name == LEFT || leads(name) || secret(name, value)
}

/// Whether a variable says where something is that a guest is not to use.
fn leads(name: &str) -> bool {
    /// Agents and the files that authorise them.
    const EXACT: &[&str] = &[
        "SSH_AUTH_SOCK",
        "SSH_AGENT_PID",
        "GPG_AGENT_INFO",
        "GNOME_KEYRING_CONTROL",
        "DBUS_SESSION_BUS_ADDRESS",
        "KRB5CCNAME",
        "DOCKER_HOST",
        "DOCKER_CONFIG",
        "DOCKER_CERT_PATH",
        "KUBECONFIG",
        "GOOGLE_APPLICATION_CREDENTIALS",
        "NETRC",
        "CONTAINER_HOST",
        "SSH_ASKPASS",
        "GIT_ASKPASS",
        // A multiplexer's, a terminal's and an editor's way of saying where
        // they take orders: the sandbox refuses the socket, and this keeps a
        // guest's own tools from trying it.
        "TMUX",
        "TMUX_PANE",
        "STY",
        "KITTY_LISTEN_ON",
        "WEZTERM_PANE",
        "ZELLIJ",
        "ZELLIJ_SESSION_NAME",
        "NVIM",
        "NVIM_LISTEN_ADDRESS",
        "INSIDE_EMACS",
        "EMACS_SOCKET_NAME",
        "EMACS_SERVER_FILE",
        "DISPLAY",
        "WAYLAND_DISPLAY",
        "XAUTHORITY",
    ];
    let upper = name.to_ascii_uppercase();
    EXACT.contains(&upper.as_str())
        || upper.starts_with("VSCODE_")
        || upper.ends_with("_SOCK")
        || upper.ends_with("_SOCKET")
}

/// Whether a variable is, by its name or what is in it, itself a credential.
fn secret(name: &str, value: &str) -> bool {
    /// Whole families: every AWS variable, not just the two that are keys,
    /// because a profile name is only useful with the files it names.
    const PREFIXES: &[&str] = &[
        "AWS_",
        "AZURE_",
        "ARM_",
        "GCP_",
        "CLOUDSDK_",
        "VAULT_",
        "OP_SESSION_",
        "OP_SERVICE_ACCOUNT",
    ];
    const WORDS: &[&str] = &[
        "TOKEN",
        "SECRET",
        "PASSWORD",
        "PASSWD",
        "PASSPHRASE",
        "API_KEY",
        "APIKEY",
        "ACCESS_KEY",
        "PRIVATE_KEY",
        "CREDENTIAL",
    ];
    /// Ends rather than words: `PASS` is in `BYPASS`, and `PWD` is a folder.
    const ENDS: &[&str] = &[
        "_KEY",
        "_PAT",
        "_PASS",
        "_PWD",
        "_AUTH",
        "_CREDS",
        "_DSN",
        "_WEBHOOK",
        "_WEBHOOK_URL",
    ];
    let upper = name.to_ascii_uppercase();
    PREFIXES.iter().any(|p| upper.starts_with(p))
        || WORDS.iter().any(|w| upper.contains(w))
        || ENDS.iter().any(|e| upper.ends_with(e))
        || url_with_password(value)
}

/// `scheme://user:password@host…` — the shape a DATABASE_URL takes, whatever
/// the variable happens to be called.
fn url_with_password(value: &str) -> bool {
    let Some((_, rest)) = value.split_once("://") else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    match authority.rsplit_once('@') {
        Some((userinfo, _)) => userinfo.contains(':'),
        None => false,
    }
}

/// How to say it out loud, in one line.
pub fn summarise(findings: &[Finding]) -> String {
    match findings.len() {
        0 => String::new(),
        1 => format!("{} ({})", findings[0].path, findings[0].reason),
        n => {
            let shown: Vec<&str> = findings.iter().take(3).map(|f| f.path.as_str()).collect();
            if n <= 3 {
                shown.join(", ")
            } else {
                format!("{}, and {} more", shown.join(", "), n - 3)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn scratch(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("ajar-secrets-{name}"));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir.canonicalize().unwrap()
    }

    fn found(dir: &Path) -> Vec<Finding> {
        let filter = Filter::build(dir).unwrap();
        scan(dir, &filter)
    }

    #[test]
    fn finds_an_env_file() {
        let dir = scratch("env");
        fs::write(dir.join(".env"), "DATABASE_URL=postgres://real\n").unwrap();
        let f = found(&dir);
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].path, ".env");
    }

    #[test]
    fn leaves_env_templates_alone() {
        let dir = scratch("env-template");
        fs::write(dir.join(".env.example"), "DATABASE_URL=\n").unwrap();
        fs::write(dir.join(".env.sample"), "TOKEN=\n").unwrap();
        assert!(found(&dir).is_empty(), "templates are meant to be shared");
    }

    #[test]
    fn finds_a_private_key_by_its_header() {
        let dir = scratch("pk");
        fs::write(
            dir.join("deploy_token"),
            "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n",
        )
        .unwrap();
        let f = found(&dir);
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].reason, "private key");
    }

    #[test]
    fn finds_credentials_hiding_in_source() {
        let dir = scratch("inline");
        fs::write(
            dir.join("config.py"),
            "REGION = 'us-east-1'\nKEY = 'AKIAIOSFODNN7EXAMPLE'\n",
        )
        .unwrap();
        let f = found(&dir);
        assert_eq!(f.len(), 1, "{f:?}");
        assert_eq!(f[0].reason, "aws access key");
    }

    #[test]
    fn ordinary_source_is_not_suspicious() {
        let dir = scratch("clean");
        fs::write(dir.join("main.rs"), "fn main() { println!(\"hello\"); }").unwrap();
        fs::write(
            dir.join("README.md"),
            "# a project\n\nSet AWS_REGION before running.\n",
        )
        .unwrap();
        fs::write(dir.join("app.ts"), "const apiKey = process.env.API_KEY;\n").unwrap();
        assert!(
            found(&dir).is_empty(),
            "false positives make the warning worthless"
        );
    }

    #[test]
    fn never_wanders_into_dependencies() {
        let dir = scratch("deps");
        fs::create_dir_all(dir.join("node_modules/pkg")).unwrap();
        fs::write(dir.join("node_modules/pkg/.env"), "TOKEN=x\n").unwrap();
        assert!(
            found(&dir).is_empty(),
            "dependencies are not the host's secrets to leak"
        );
    }

    #[test]
    fn honours_gitignore_the_same_way_the_tree_does() {
        let dir = scratch("ignored");
        fs::write(dir.join(".gitignore"), "private/\n").unwrap();
        fs::create_dir_all(dir.join("private")).unwrap();
        fs::write(dir.join("private/.env"), "TOKEN=x\n").unwrap();
        assert!(found(&dir).is_empty());
    }

    #[test]
    fn credentials_in_the_environment_are_withheld() {
        for (name, value) in [
            ("AWS_SECRET_ACCESS_KEY", "x"),
            ("AWS_PROFILE", "work"),
            ("GITHUB_TOKEN", "ghp_x"),
            ("STRIPE_API_KEY", "sk_x"),
            ("OPENAI_KEY", "x"),
            ("GITLAB_PAT", "x"),
            ("DB_PASSWORD", "x"),
            ("SSH_AUTH_SOCK", "/tmp/ssh-x/agent.1"),
            ("DBUS_SESSION_BUS_ADDRESS", "unix:path=/run/user/1000/bus"),
            ("DATABASE_URL", "postgres://app:hunter2@db:5432/app"),
            ("REDIS", "redis://:hunter2@localhost:6379/0"),
            ("DB_PASS", "x"),
            ("PGPASSWORD", "x"),
            ("NPM_CONFIG__AUTH", "x"),
            ("ERRORS_DSN", "x"),
            ("SLACK_WEBHOOK_URL", "https://hooks.example.com/x"),
            // Not credentials: where a program of the host's takes orders.
            ("TMUX", "/tmp/tmux-501/default,1,0"),
            ("KITTY_LISTEN_ON", "unix:/tmp/kitty-1"),
            ("VSCODE_IPC_HOOK_CLI", "/tmp/vscode-ipc-1.sock"),
            ("NVIM", "/tmp/nvim.me/1/nvim.1.0"),
            ("DISPLAY", ":0"),
        ] {
            assert!(withhold(name, value), "{name}={value} would reach a guest");
        }
    }

    #[test]
    fn the_toolchain_environment_is_left_alone() {
        // Withholding these would break the thing a guest was lent the machine
        // for, and a sandbox that breaks builds gets switched off.
        for (name, value) in [
            ("PATH", "/usr/bin:/bin"),
            ("LD_LIBRARY_PATH", "/opt/lib"),
            ("HOME", "/home/x"),
            ("LANG", "en_GB.UTF-8"),
            ("CARGO_HOME", "/home/x/.cargo"),
            ("NVM_DIR", "/home/x/.nvm"),
            ("EDITOR", "vim"),
            ("API_URL", "https://api.example.com/v1"),
            ("PROXY", "http://user@proxy:8080"),
            ("PWD", "/home/x"),
            ("OLDPWD", "/home/x"),
            ("COMPASS_VERSION", "1"),
            ("TMUX_VERSION", "3"),
            ("TERM_PROGRAM", "vscode"),
        ] {
            assert!(
                !withhold(name, value),
                "{name} was withheld, which breaks work"
            );
        }
    }

    #[test]
    fn what_only_leads_somewhere_stays_with_the_agent() {
        // The sandbox is built from these, so they are not left behind when
        // the agent starts over; a credential is.
        for name in ["SSH_AUTH_SOCK", "TMUX", "DBUS_SESSION_BUS_ADDRESS"] {
            assert!(withhold(name, "/tmp/x") && !secret(name, "/tmp/x"));
        }
        assert!(secret("GITHUB_TOKEN", "x"));
        assert!(withhold(LEFT, "GITHUB_TOKEN"));
    }

    #[test]
    fn a_summary_stays_short() {
        let many: Vec<Finding> = (0..9)
            .map(|i| Finding {
                path: format!("f{i}/.env"),
                reason: "environment file",
            })
            .collect();
        let s = summarise(&many);
        assert!(s.contains("and 6 more"), "{s}");
        assert!(s.len() < 80, "{s}");
        assert_eq!(summarise(&[]), "");
    }
}
