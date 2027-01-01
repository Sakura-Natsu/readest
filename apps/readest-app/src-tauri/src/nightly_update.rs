//! Nightly update channel: base-aware version comparator + verify/install
//! commands. The comparator mirrors `src/utils/version.ts::isUpdateNewer` and is
//! validated against the same matrix.

use semver::Version;

/// Returns the 10-digit nightly stamp if the prerelease is exactly `YYYYMMDDHH`.
fn parse_stamp(v: &Version) -> Option<u64> {
    let pre = v.pre.as_str();
    if pre.len() == 10 && pre.bytes().all(|b| b.is_ascii_digit()) {
        pre.parse::<u64>().ok()
    } else {
        None
    }
}

/// Base-aware "is `candidate` newer than `current`?" — see version.ts for the rule.
pub fn is_update_newer(candidate: &str, current: &str) -> bool {
    let (c, cur) = match (Version::parse(candidate), Version::parse(current)) {
        (Ok(c), Ok(cur)) => (c, cur),
        _ => return false,
    };
    let c_base = (c.major, c.minor, c.patch);
    let cur_base = (cur.major, cur.minor, cur.patch);
    if c_base != cur_base {
        return c_base > cur_base;
    }
    match (parse_stamp(&c), parse_stamp(&cur)) {
        (Some(_), None) => true,
        (None, Some(_)) => false,
        (Some(cs), Some(curs)) => cs > curs,
        (None, None) => false,
    }
}

/// Base64-decode `s` and interpret the bytes as UTF-8, mirroring Tauri's
/// `base64_to_string` (`tauri-plugin-updater-2.10.1/src/updater.rs:1465`).
fn base64_to_string(s: &str) -> Option<String> {
    use base64::Engine;
    let decoded = base64::engine::general_purpose::STANDARD.decode(s).ok()?;
    String::from_utf8(decoded).ok()
}

/// Verify a downloaded artifact against a minisign signature using the embedded
/// updater public key. `pub_key` is the base64 blob from `tauri.conf.json`
/// `updater.pubkey` and `signature` is the base64 contents of the artifact's
/// `.sig` file — the same two inputs Tauri's own updater consumes. This mirrors
/// `verify_signature` (`tauri-plugin-updater-2.10.1/src/updater.rs:1453`) so a
/// nightly artifact accepted here is also accepted by Tauri's installer.
#[tauri::command]
pub async fn verify_update_signature<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    path: String,
    signature: String,
    pub_key: String,
) -> bool {
    let Ok(path) = crate::transfer_file::ensure_path_allowed(&app, &path) else {
        return false;
    };
    let Ok(data) = tokio::fs::read(&path).await else {
        return false;
    };
    verify_signature_impl(&data, &signature, &pub_key)
}

/// File-IO-free core of [`verify_update_signature`], so the signature check can
/// be unit-tested without touching the filesystem. Returns `true` only when
/// `data` is covered by `signature` under `pub_key`; any decode error or
/// verification failure returns `false` (fail-closed).
fn verify_signature_impl(data: &[u8], signature: &str, pub_key: &str) -> bool {
    use minisign_verify::{PublicKey, Signature};

    let Some(pub_key_decoded) = base64_to_string(pub_key) else {
        return false;
    };
    let Ok(public_key) = PublicKey::decode(&pub_key_decoded) else {
        return false;
    };
    let Some(signature_decoded) = base64_to_string(signature) else {
        return false;
    };
    let Ok(sig) = Signature::decode(&signature_decoded) else {
        return false;
    };
    public_key.verify(data, &sig, true).is_ok()
}

/// Validates that `path` resolves to an existing regular file strictly inside
/// one of `allowed_dirs` after canonicalization (blocking relative paths, `..`
/// traversal, and symlinks escaping the allowlisted directory), then verifies
/// its bytes against `signature` using `pub_key`.
#[cfg(any(desktop, test))]
fn validate_and_verify_update_path(
    path: &std::path::Path,
    allowed_dirs: &[std::path::PathBuf],
    signature: &str,
    pub_key: &str,
) -> std::result::Result<std::path::PathBuf, String> {
    if signature.trim().is_empty() {
        return Err("missing update signature".into());
    }
    if !path.is_absolute()
        || path
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err("update path must be absolute without parent traversal".into());
    }

    let canonical_path =
        std::fs::canonicalize(path).map_err(|e| format!("failed to resolve update path: {e}"))?;
    if !canonical_path.is_file() {
        return Err("update path is not a regular file".into());
    }

    let canonical_allowed: Vec<std::path::PathBuf> = allowed_dirs
        .iter()
        .filter_map(|dir| std::fs::canonicalize(dir).ok())
        .collect();
    let in_allowed_dir = canonical_allowed
        .iter()
        .any(|dir| canonical_path.starts_with(dir) && canonical_path != *dir);
    if !in_allowed_dir {
        return Err("update path is outside the allowlisted update directory".into());
    }

    let data =
        std::fs::read(&canonical_path).map_err(|e| format!("failed to read update file: {e}"))?;
    if !verify_signature_impl(&data, signature, pub_key) {
        return Err("update signature verification failed".into());
    }

    Ok(canonical_path)
}

#[cfg(desktop)]
fn embedded_updater_pubkey<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
) -> std::result::Result<String, String> {
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|v| v.get("pubkey"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| "updater public key is not configured".into())
}

#[cfg(desktop)]
fn allowed_update_dirs<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Vec<std::path::PathBuf> {
    #[cfg(target_os = "windows")]
    {
        let _ = app;
        std::env::current_exe()
            .ok()
            .and_then(|exe| exe.parent().map(std::path::Path::to_path_buf))
            .into_iter()
            .collect()
    }
    #[cfg(target_os = "linux")]
    {
        use tauri::Manager;
        [
            app.path().app_cache_dir().ok(),
            app.path().desktop_dir().ok(),
        ]
        .into_iter()
        .flatten()
        .collect()
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    {
        let _ = app;
        Vec::new()
    }
}

/// Verifies a downloaded portable executable (Windows) or AppImage (Linux)
/// against the embedded updater minisign public key and allowlisted update
/// directories, then spawns it directly without invoking a shell interpreter.
#[cfg(desktop)]
#[tauri::command]
pub async fn launch_verified_update<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    path: String,
    signature: String,
) -> std::result::Result<(), String> {
    let pub_key = embedded_updater_pubkey(&app)?;
    let allowed_dirs = allowed_update_dirs(&app);
    let target = std::path::PathBuf::from(&path);

    let canonical_path = tokio::task::spawn_blocking(move || {
        validate_and_verify_update_path(&target, &allowed_dirs, &signature, &pub_key)
    })
    .await
    .map_err(|e| format!("failed to join update verification task: {e}"))??;

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

        std::process::Command::new(&canonical_path)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP)
            .spawn()
            .map_err(|e| format!("failed to launch verified update: {e}"))?;
        Ok(())
    }

    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::PermissionsExt;
        use std::os::unix::process::CommandExt;

        let mut perms = std::fs::metadata(&canonical_path)
            .map_err(|e| format!("failed to read update file metadata: {e}"))?
            .permissions();
        perms.set_mode(perms.mode() | 0o111);
        std::fs::set_permissions(&canonical_path, perms)
            .map_err(|e| format!("failed to mark update executable: {e}"))?;

        extern "C" {
            fn setsid() -> i32;
        }

        let mut cmd = std::process::Command::new(&canonical_path);
        cmd.stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        // SAFETY: `setsid` is async-signal-safe per POSIX and places the child
        // in its own session so it survives the current process exiting.
        unsafe {
            cmd.pre_exec(|| {
                if setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        cmd.spawn()
            .map_err(|e| format!("failed to launch verified update: {e}"))?;
        Ok(())
    }

    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    {
        let _ = canonical_path;
        Err("launch_verified_update is only supported on Windows and Linux".into())
    }
}

/// Progress event streamed to the JS install dialog over an IPC `Channel`.
#[cfg(desktop)]
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NightlyProgress {
    pub event: String, // "progress" | "finished"
    pub downloaded: u64,
    pub content_length: u64,
}

/// Drives the Tauri updater against a single nightly/stable manifest endpoint
/// with the base-aware [`is_update_newer`] comparator, then downloads, installs
/// and relaunches. Reuses Tauri's minisign verification and native installers
/// (`.app.tar.gz` on macOS, NSIS on Windows). Progress is streamed to the JS
/// dialog over `channel`.
#[cfg(desktop)]
#[tauri::command]
pub async fn install_nightly_update<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    endpoint: String,
    channel: tauri::ipc::Channel<NightlyProgress>,
) -> std::result::Result<(), String> {
    use tauri::Url;
    use tauri_plugin_updater::UpdaterExt;

    let url = Url::parse(&endpoint).map_err(|e| e.to_string())?;
    let updater = app
        .updater_builder()
        .endpoints(vec![url])
        .map_err(|e| e.to_string())?
        .version_comparator(|current, release| {
            is_update_newer(&release.version.to_string(), &current.to_string())
        })
        // Same bounds as download_file: a stalled download fails instead of
        // leaving the dialog at its last progress forever.
        .configure_client(|client| {
            client
                .connect_timeout(crate::transfer_file::CONNECT_TIMEOUT)
                .read_timeout(crate::transfer_file::READ_TIMEOUT)
        })
        .build()
        .map_err(|e| e.to_string())?;

    let Some(update) = updater.check().await.map_err(|e| e.to_string())? else {
        return Err("no update available".into());
    };

    let mut downloaded: u64 = 0;
    let progress_channel = channel.clone();
    update
        .download_and_install(
            move |chunk, total| {
                downloaded += chunk as u64;
                let _ = progress_channel.send(NightlyProgress {
                    event: "progress".into(),
                    downloaded,
                    content_length: total.unwrap_or(0),
                });
            },
            move || {
                let _ = channel.send(NightlyProgress {
                    event: "finished".into(),
                    downloaded: 0,
                    content_length: 0,
                });
            },
        )
        .await
        .map_err(|e| e.to_string())?;

    app.restart()
}

#[cfg(test)]
mod tests {
    use super::{is_update_newer, validate_and_verify_update_path, verify_signature_impl};
    use std::path::PathBuf;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "readest-nightly-update-test-{label}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4()
            ));
            std::fs::create_dir_all(&dir).expect("create temp dir");
            Self(dir)
        }

        fn path(&self) -> &std::path::Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    // Fixtures generated with a THROWAWAY minisign keypair (`tauri signer
    // generate`/`sign`) over the exact bytes in TEST_DATA. The private key was
    // discarded; the public key + signature below are safe to embed. These
    // mirror the real inputs: `pub_key` is base64 of the `.pub` file (== the
    // tauri.conf `updater.pubkey` format) and `signature` is the base64 `.sig`
    // contents (== the manifest `signature` field).
    const TEST_DATA: &[u8] = b"readest-nightly-verify-test\n";
    const TEST_PUBKEY_B64: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEZFQTAxMjIzNUEwRkE0OUIKUldTYnBBOWFJeEtnL2x4Q3dKR3dSWVJCY3dLNXdCR1l4d1YyVkhaZUppOVVNVm1kOGprbU85bTMK";
    const TEST_SIG_B64: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVTYnBBOWFJeEtnL3RvRC83dEJEUXZONVFZM1hranhKTUZxQzllR2lGWnNjckZMbCtOa3RXMi80aFdDYUNDUkdOa0NqUjJUQkZDL2dqaUVTeURlNzI0cW1BcUlZY2ZsOGcwPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzgxNDE0MzExCWZpbGU6bnYuYmluCkQzajlpbVZPOXVDYXdna2JBVWZ0TTE4K1d1cWdEYWVYQzVraGh4U1ZuOGNSTDZaOU5zV093OEVDajBvV0JydVV5VGY2K0tkb0hBbGJHYWprK0NsNUN3PT0K";

    #[test]
    fn launch_validation_accepts_signed_file_in_allowlisted_dir() {
        let allowed = TempDir::new("allowed");
        let artifact = allowed.path().join("Readest_1.0.0_x86_64.AppImage");
        std::fs::write(&artifact, TEST_DATA).unwrap();

        let canonical = validate_and_verify_update_path(
            &artifact,
            &[allowed.path().to_path_buf()],
            TEST_SIG_B64,
            TEST_PUBKEY_B64,
        )
        .expect("signed artifact inside allowlisted dir must pass");
        assert_eq!(canonical, std::fs::canonicalize(&artifact).unwrap());
    }

    #[test]
    fn launch_validation_rejects_path_outside_allowlisted_dir() {
        let allowed = TempDir::new("allowed-outside");
        let outside = TempDir::new("outside");
        let artifact = outside.path().join("Readest_1.0.0_x86_64.AppImage");
        std::fs::write(&artifact, TEST_DATA).unwrap();

        let err = validate_and_verify_update_path(
            &artifact,
            &[allowed.path().to_path_buf()],
            TEST_SIG_B64,
            TEST_PUBKEY_B64,
        )
        .unwrap_err();
        assert!(
            err.contains("outside the allowlisted"),
            "unexpected error: {err}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn launch_validation_rejects_symlink_escaping_allowlisted_dir() {
        let allowed = TempDir::new("allowed-symlink");
        let outside = TempDir::new("outside-symlink");
        let real_artifact = outside.path().join("Readest_1.0.0_x86_64.AppImage");
        std::fs::write(&real_artifact, TEST_DATA).unwrap();

        let symlink_path = allowed.path().join("Readest_1.0.0_x86_64.AppImage");
        std::os::unix::fs::symlink(&real_artifact, &symlink_path).unwrap();

        let err = validate_and_verify_update_path(
            &symlink_path,
            &[allowed.path().to_path_buf()],
            TEST_SIG_B64,
            TEST_PUBKEY_B64,
        )
        .unwrap_err();
        assert!(
            err.contains("outside the allowlisted"),
            "unexpected error: {err}"
        );
    }

    #[test]
    fn launch_validation_rejects_invalid_or_missing_signature() {
        let allowed = TempDir::new("allowed-sig");
        let artifact = allowed.path().join("Readest_1.0.0_x86_64.AppImage");
        std::fs::write(&artifact, TEST_DATA).unwrap();

        let missing_err = validate_and_verify_update_path(
            &artifact,
            &[allowed.path().to_path_buf()],
            "",
            TEST_PUBKEY_B64,
        )
        .unwrap_err();
        assert!(
            missing_err.contains("missing"),
            "unexpected error: {missing_err}"
        );

        let invalid_err = validate_and_verify_update_path(
            &artifact,
            &[allowed.path().to_path_buf()],
            "not-a-valid-signature",
            TEST_PUBKEY_B64,
        )
        .unwrap_err();
        assert!(
            invalid_err.contains("signature verification failed"),
            "unexpected error: {invalid_err}"
        );

        // Tampered file content with valid signature must also be rejected.
        std::fs::write(&artifact, b"tampered-binary").unwrap();
        let tampered_err = validate_and_verify_update_path(
            &artifact,
            &[allowed.path().to_path_buf()],
            TEST_SIG_B64,
            TEST_PUBKEY_B64,
        )
        .unwrap_err();
        assert!(
            tampered_err.contains("signature verification failed"),
            "unexpected error: {tampered_err}"
        );
    }

    #[test]
    fn launch_validation_rejects_parent_traversal_and_relative_paths() {
        let allowed = TempDir::new("allowed-traversal");
        let traversal = allowed.path().join("..").join("Readest.AppImage");

        let traversal_err = validate_and_verify_update_path(
            &traversal,
            &[allowed.path().to_path_buf()],
            TEST_SIG_B64,
            TEST_PUBKEY_B64,
        )
        .unwrap_err();
        assert!(
            traversal_err.contains("parent traversal"),
            "unexpected error: {traversal_err}"
        );

        let relative_err = validate_and_verify_update_path(
            std::path::Path::new("Readest.AppImage"),
            &[allowed.path().to_path_buf()],
            TEST_SIG_B64,
            TEST_PUBKEY_B64,
        )
        .unwrap_err();
        assert!(
            relative_err.contains("absolute"),
            "unexpected error: {relative_err}"
        );
    }

    #[test]
    fn verify_accepts_valid_signature() {
        assert!(verify_signature_impl(
            TEST_DATA,
            TEST_SIG_B64,
            TEST_PUBKEY_B64
        ));
    }

    #[test]
    fn verify_rejects_tampered_data() {
        // Correct key + correct signature, but the bytes changed → must fail.
        assert!(!verify_signature_impl(
            b"readest-nightly-verify-TAMPERED\n",
            TEST_SIG_B64,
            TEST_PUBKEY_B64
        ));
    }

    #[test]
    fn verify_rejects_bad_signature() {
        assert!(!verify_signature_impl(
            TEST_DATA,
            "not-base64-!!!",
            TEST_PUBKEY_B64
        ));
        assert!(!verify_signature_impl(TEST_DATA, "", TEST_PUBKEY_B64));
    }

    #[test]
    fn verify_rejects_malformed_pubkey() {
        assert!(!verify_signature_impl(TEST_DATA, TEST_SIG_B64, "aGVsbG8="));
        assert!(!verify_signature_impl(TEST_DATA, TEST_SIG_B64, ""));
    }

    #[test]
    fn matrix() {
        let cases: &[(&str, &str, bool)] = &[
            ("0.11.5", "0.11.4-2026061406", true),
            ("0.11.4-2026061506", "0.11.4-2026061406", true),
            ("0.11.4-2026061406", "0.11.4-2026061506", false),
            ("0.11.4", "0.11.4-2026061406", false),
            ("0.11.4-2026061406", "0.11.4", true),
            ("0.11.5-2026070106", "0.11.4", true),
            ("0.11.4", "0.11.4", false),
            ("0.11.4-2026061406", "0.11.4-2026061406", false),
            ("0.11.4-rc.1", "0.11.4", false),
            ("", "0.11.4", false),
            ("0.11.4", "", false),
        ];
        for (cand, cur, want) in cases {
            assert_eq!(
                is_update_newer(cand, cur),
                *want,
                "is_update_newer({cand}, {cur})"
            );
        }
    }
}
