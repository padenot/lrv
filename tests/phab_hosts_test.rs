//! Unix only: the test points `HOME` at a temporary `.arcrc`, but on Windows
//! `dirs::home_dir` ignores `HOME` and asks the shell for the profile folder.
#![cfg(unix)]

use std::fs;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// A Conduit stand-in that records the `api.token` of every request.
async fn mock_conduit() -> (String, Arc<Mutex<Vec<String>>>) {
    let tokens = Arc::new(Mutex::new(Vec::new()));
    let seen = tokens.clone();
    let app = axum::Router::new().fallback(move |body: String| {
        let seen = seen.clone();
        async move {
            let token = body
                .split('&')
                .find_map(|pair| pair.strip_prefix("api.token="))
                .unwrap_or("")
                .to_string();
            seen.lock().unwrap().push(token);
            axum::Json(serde_json::json!({
                "result": null,
                "error_code": "ERR-TEST",
                "error_info": "not implemented",
            }))
        }
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (base, tokens)
}

#[tokio::test]
async fn trailer_fetch_sends_each_host_its_own_token() {
    let (a, b) = fetch_tokens_from_two_hosts(None).await;
    assert!(a.iter().all(|t| t == "token-a"), "{a:?}");
    assert!(b.iter().all(|t| t == "token-b"), "{b:?}");
}

#[tokio::test]
async fn environment_token_goes_only_to_the_configured_host() {
    let (a, b) = fetch_tokens_from_two_hosts(Some("env-token")).await;
    assert!(a.iter().all(|t| t == "env-token"), "{a:?}");
    assert!(b.iter().all(|t| t == "token-b"), "{b:?}");
}

/// Run a two-commit series whose trailers name two mock Conduit hosts, with host A configured
/// as PHABRICATOR_BASE_URL and both hosts in ~/.arcrc. Returns the tokens each host received.
async fn fetch_tokens_from_two_hosts(env_token: Option<&str>) -> (Vec<String>, Vec<String>) {
    let (host_a, tokens_a) = mock_conduit().await;
    let (host_b, tokens_b) = mock_conduit().await;

    let dir = std::env::temp_dir().join(format!(
        "lrv-phab-hosts-{}-{}",
        std::process::id(),
        env_token.is_some()
    ));
    let _ = fs::remove_dir_all(&dir);
    let repo = dir.join("repo");
    fs::create_dir_all(&repo).unwrap();
    let git = |args: &[&str]| {
        let status = Command::new("git")
            .args(["-c", "user.name=Test", "-c", "user.email=test@example.com"])
            .args(args)
            .current_dir(&repo)
            .stdout(Stdio::null())
            .status()
            .unwrap();
        assert!(status.success(), "git {args:?}");
    };
    git(&["init", "-q"]);
    fs::write(repo.join("a.txt"), "base\n").unwrap();
    git(&["add", "a.txt"]);
    git(&["commit", "-qm", "Base"]);
    for (content, host, id) in [("one\n", &host_a, 1), ("two\n", &host_b, 2)] {
        fs::write(repo.join("a.txt"), content).unwrap();
        git(&[
            "commit",
            "-qam",
            &format!("Change {id}\n\nDifferential Revision: {host}/D{id}"),
        ]);
    }
    fs::write(
        dir.join(".arcrc"),
        serde_json::json!({
            "hosts": {
                format!("{host_a}/api/"): { "token": "token-a" },
                format!("{host_b}/api/"): { "token": "token-b" },
            }
        })
        .to_string(),
    )
    .unwrap();

    let mut command = Command::new(env!("CARGO_BIN_EXE_lrv"));
    command
        .args([
            "--no-open",
            "--port",
            "0",
            "--series",
            "HEAD~2..HEAD",
            "--phab-revision",
        ])
        .current_dir(&repo)
        .env("HOME", &dir)
        .env("PHABRICATOR_BASE_URL", &host_a)
        .env_remove("PHABRICATOR_API_KEY")
        .env_remove("PHABRICATOR_TOKEN")
        .env("LRV_SERVER_DIR", dir.join("servers"))
        .env("LRV_COMMENT_DB", dir.join("comments.db"))
        .env("XDG_CONFIG_HOME", dir.join("config"))
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Some(token) = env_token {
        command.env("PHABRICATOR_API_KEY", token);
    }
    let mut child = command.spawn().unwrap();

    let deadline = Instant::now() + Duration::from_secs(10);
    while tokens_a.lock().unwrap().is_empty() || tokens_b.lock().unwrap().is_empty() {
        if Instant::now() > deadline || child.try_wait().unwrap().is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let _ = child.kill();
    let _ = child.wait();
    let _ = fs::remove_dir_all(&dir);

    let tokens_a = tokens_a.lock().unwrap().clone();
    let tokens_b = tokens_b.lock().unwrap().clone();
    assert!(
        !tokens_a.is_empty() && !tokens_b.is_empty(),
        "both hosts are queried"
    );
    (tokens_a, tokens_b)
}
