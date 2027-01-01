// Writes a Read Aloud chapter pack from the book's TTS cache without moving
// the audio through JS. On Android every byte JS sends to Rust crosses the
// IPC bridge as a JSON number (about 1 MB/s), so reading each sentence out of
// the cache database and writing it back as a pack took minutes for a long
// chapter. JS only needs each sentence's length to build the sidecar.
//
// Packs live in `<app cache>/tts-cache/<book hash>/packs/`, beside the book's
// `cache.db`. JS names files only by plain file name, never by path.

use serde::Deserialize;
use serde_json::{json, Value as JsonValue};
use std::collections::HashMap;
use std::fs::File;
use std::future::Future;
use std::io::{BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Component, Path};
use tauri::{AppHandle, Manager, Runtime, State};
use tauri_plugin_turso::DbInstances;

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum PackPart {
    /// A loose sentence: its audio BLOB in the cache database.
    Entry { key: String },
    /// A sentence already packed for another section: a range of that pack.
    Range {
        pack: String,
        offset: u64,
        length: u64,
    },
}

/// `name` if it is a single plain file name: no separator, `..` or root.
fn file_name(name: &str) -> Result<&str, String> {
    let mut components = Path::new(name).components();
    match (components.next(), components.next()) {
        (Some(Component::Normal(_)), None) => Ok(name),
        _ => Err(format!("not a plain file name: {name:?}")),
    }
}

/// Writes `parts` in order to `packs_dir/name` using blocking I/O and returns each part's length.
fn write_pack_blocking<F, Fut>(
    packs_dir: &Path,
    name: &str,
    parts: Vec<PackPart>,
    mut audio_of: F,
) -> Result<Vec<u64>, String>
where
    F: FnMut(String) -> Fut,
    Fut: Future<Output = Result<Vec<u8>, String>>,
{
    let target = packs_dir.join(file_name(name)?);
    let mut writer = BufWriter::new(File::create(target).map_err(|e| e.to_string())?);
    let mut sources: HashMap<String, File> = HashMap::new();
    let mut lengths = Vec::with_capacity(parts.len());
    for part in parts {
        let len = match part {
            PackPart::Entry { key } => {
                let bytes = tauri::async_runtime::block_on(audio_of(key))?;
                writer.write_all(&bytes).map_err(|e| e.to_string())?;
                bytes.len() as u64
            }
            PackPart::Range {
                pack,
                offset,
                length,
            } => {
                let pack_name = file_name(&pack)?;
                if !sources.contains_key(pack_name) {
                    let file = File::open(packs_dir.join(pack_name)).map_err(|e| e.to_string())?;
                    sources.insert(pack_name.to_string(), file);
                }
                let source = sources
                    .get_mut(pack_name)
                    .expect("source pack was just inserted");
                source
                    .seek(SeekFrom::Start(offset))
                    .map_err(|e| e.to_string())?;
                let copied = std::io::copy(&mut source.take(length), &mut writer)
                    .map_err(|e| e.to_string())?;
                if copied != length {
                    return Err(format!("{pack} is shorter than {offset}+{length}"));
                }
                copied
            }
        };
        lengths.push(len);
    }
    writer.flush().map_err(|e| e.to_string())?;
    Ok(lengths)
}

/// Writes `parts` in order to `packs_dir/name` and returns each part's length.
async fn write_pack<F, Fut>(
    packs_dir: &Path,
    name: &str,
    parts: Vec<PackPart>,
    audio_of: F,
) -> Result<Vec<u64>, String>
where
    F: FnMut(String) -> Fut + Send + 'static,
    Fut: Future<Output = Result<Vec<u8>, String>>,
{
    let packs_dir = packs_dir.to_path_buf();
    let name = name.to_string();
    tauri::async_runtime::spawn_blocking(move || {
        write_pack_blocking(&packs_dir, &name, parts, audio_of)
    })
    .await
    .map_err(|e| format!("join error: {e}"))?
}

#[tauri::command]
pub async fn tts_write_pack<R: Runtime>(
    app: AppHandle<R>,
    dbs: State<'_, DbInstances>,
    book_hash: String,
    name: String,
    parts: Vec<PackPart>,
) -> Result<Vec<u64>, String> {
    let book_dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| e.to_string())?
        .join("tts-cache")
        .join(file_name(&book_hash)?);
    // The connection JS opened on this book's cache.db, whatever spelling of
    // the path it used. Snapshot open DBs before canonicalizing paths on a
    // blocking thread so neither the mutex nor Tokio workers block on disk I/O.
    let open_dbs: Vec<_> = {
        let guard = dbs.0.lock().await;
        guard
            .iter()
            .map(|(key, conn)| (key.clone(), conn.clone()))
            .collect()
    };
    let db_path = book_dir.join("cache.db");
    let conn = tauri::async_runtime::spawn_blocking(move || {
        let db_file = db_path.canonicalize().map_err(|e| e.to_string())?;
        open_dbs
            .into_iter()
            .find(|(key, _)| {
                let path = Path::new(key.strip_prefix("sqlite:").unwrap_or(key));
                path.canonicalize().is_ok_and(|path| path == db_file)
            })
            .map(|(_, conn)| conn)
            .ok_or_else(|| "the book's TTS cache is not open".to_string())
    })
    .await
    .map_err(|e| format!("join error: {e}"))??;
    write_pack(&book_dir.join("packs"), &name, parts, move |key| {
        let conn = conn.clone();
        async move {
            let rows = conn
                .select("SELECT audio FROM entries WHERE key = ?", vec![json!(key)])
                .await
                .map_err(|e| e.to_string())?;
            // The plugin returns a BLOB as an array of byte values.
            match rows.first().and_then(|row| row.get("audio")) {
                Some(JsonValue::Array(bytes)) => bytes
                    .iter()
                    .map(|byte| byte.as_u64().map(|byte| byte as u8))
                    .collect::<Option<Vec<u8>>>()
                    .ok_or_else(|| format!("bad audio for {key}")),
                _ => Err(format!("no audio for {key}")),
            }
        }
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    };
    use std::time::{Duration, Instant};

    fn packs_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("tts-pack-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("packs")).expect("create packs dir");
        dir
    }

    fn audio(
        entries: &[(&str, &[u8])],
    ) -> impl FnMut(String) -> std::future::Ready<Result<Vec<u8>, String>> {
        let entries: HashMap<String, Vec<u8>> = entries
            .iter()
            .map(|(key, bytes)| (key.to_string(), bytes.to_vec()))
            .collect();
        move |key| {
            std::future::ready(
                entries
                    .get(&key)
                    .cloned()
                    .ok_or(format!("no audio for {key}")),
            )
        }
    }

    fn range(pack: &str, offset: u64, length: u64) -> PackPart {
        PackPart::Range {
            pack: pack.into(),
            offset,
            length,
        }
    }

    fn entry(key: &str) -> PackPart {
        PackPart::Entry { key: key.into() }
    }

    #[tokio::test]
    async fn writes_entries_and_pack_ranges_in_order() {
        let dir = packs_dir("concat");
        let packs = dir.join("packs");
        std::fs::write(packs.join("0-old.mp3"), [9, 8, 7, 6]).expect("write old pack");
        let parts = vec![entry("a"), range("0-old.mp3", 1, 2), entry("b"), entry("a")];
        let lengths = write_pack(
            &packs,
            "tmp-1-new.mp3",
            parts,
            audio(&[("a", &[1, 2, 3]), ("b", &[4, 5])]),
        )
        .await
        .expect("write pack");
        assert_eq!(lengths, vec![3, 2, 2, 3]);
        assert_eq!(
            std::fs::read(packs.join("tmp-1-new.mp3")).expect("read pack"),
            vec![1, 2, 3, 8, 7, 4, 5, 1, 2, 3]
        );
        std::fs::remove_dir_all(&dir).expect("clean up");
    }

    #[tokio::test]
    async fn names_cannot_leave_the_packs_folder() {
        let dir = packs_dir("confine");
        let packs = dir.join("packs");
        std::fs::write(dir.join("cache.db"), [1, 2, 3]).expect("write db stand-in");
        for name in ["../escape.mp3", "a/b.mp3", "/tmp/escape.mp3", "..", ".", ""] {
            assert!(
                write_pack(&packs, name, vec![], audio(&[])).await.is_err(),
                "wrote to {name:?}"
            );
            assert!(
                write_pack(&packs, "x.mp3", vec![range(name, 0, 1)], audio(&[]))
                    .await
                    .is_err(),
                "read from {name:?}"
            );
        }
        assert!(!dir.join("escape.mp3").exists());
        assert!(file_name("../hash").is_err() && file_name("0123abcd").is_ok());
        std::fs::remove_dir_all(&dir).expect("clean up");
    }

    #[tokio::test]
    async fn reuses_source_handle_across_repeated_and_zero_length_ranges() {
        let dir = packs_dir("reuse");
        let packs = dir.join("packs");
        std::fs::write(packs.join("0-old.mp3"), [10, 11, 12, 13, 14, 15]).expect("write old pack");
        std::fs::write(packs.join("1-other.mp3"), [20, 21, 22]).expect("write other pack");
        let parts = vec![
            range("0-old.mp3", 4, 2),
            range("0-old.mp3", 2, 0),
            range("0-old.mp3", 0, 3),
            entry("mid"),
            range("1-other.mp3", 1, 2),
            range("0-old.mp3", 6, 0),
            range("0-old.mp3", 1, 4),
        ];
        let lengths = write_pack(&packs, "2-new.mp3", parts, audio(&[("mid", &[99])]))
            .await
            .expect("write pack");
        assert_eq!(lengths, vec![2, 0, 3, 1, 2, 0, 4]);
        assert_eq!(
            std::fs::read(packs.join("2-new.mp3")).expect("read pack"),
            vec![14, 15, 10, 11, 12, 99, 21, 22, 11, 12, 13, 14]
        );
        std::fs::remove_dir_all(&dir).expect("clean up");
    }

    #[tokio::test]
    async fn fails_on_a_missing_entry_or_a_short_range() {
        let dir = packs_dir("missing");
        let packs = dir.join("packs");
        std::fs::write(packs.join("0-old.mp3"), [1, 2]).expect("write old pack");
        for part in [
            entry("absent"),
            range("0-old.mp3", 1, 5),
            range("0-old.mp3", 2, 1),
            range("gone.mp3", 0, 1),
        ] {
            assert!(write_pack(&packs, "x.mp3", vec![part], audio(&[]))
                .await
                .is_err());
        }
        let err = write_pack(
            &packs,
            "short.mp3",
            vec![range("0-old.mp3", 0, 2), range("0-old.mp3", 1, 5)],
            audio(&[]),
        )
        .await
        .expect_err("short range after valid range must fail");
        assert_eq!(err, "0-old.mp3 is shorter than 1+5");
        std::fs::remove_dir_all(&dir).expect("clean up");
    }

    #[tokio::test]
    async fn compacting_multi_megabyte_pack_does_not_stall_tokio_worker() {
        let dir = packs_dir("nonblocking");
        let packs = dir.join("packs");
        let chunk_size: u64 = 64 * 1024;
        let num_ranges: u64 = 512; // 32 MiB
        let source_data = vec![0x5Au8; (chunk_size * num_ranges) as usize];
        std::fs::write(packs.join("0-big.mp3"), &source_data).expect("write big pack");

        let parts: Vec<PackPart> = (0..num_ranges)
            .map(|i| range("0-big.mp3", i * chunk_size, chunk_size))
            .collect();

        let done = Arc::new(AtomicBool::new(false));
        let done_for_timer = done.clone();
        let timer_handle = tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_millis(1));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            // Consume the immediate first tick so we measure real timer intervals.
            interval.tick().await;
            let mut ticks = 0usize;
            let mut last = Instant::now();
            let mut max_gap = Duration::ZERO;
            while !done_for_timer.load(Ordering::Relaxed) {
                interval.tick().await;
                let now = Instant::now();
                max_gap = max_gap.max(now.saturating_duration_since(last));
                last = now;
                ticks += 1;
            }
            (ticks, max_gap)
        });

        // Give the timer task a turn before starting compaction.
        tokio::task::yield_now().await;

        let lengths = write_pack(&packs, "1-compacted.mp3", parts, audio(&[]))
            .await
            .expect("compact multi-MB pack");
        done.store(true, Ordering::Relaxed);

        let (ticks, max_gap) = timer_handle.await.expect("timer task joined");
        assert_eq!(lengths.len(), num_ranges as usize);
        assert_eq!(lengths.iter().sum::<u64>(), chunk_size * num_ranges);
        assert_eq!(
            std::fs::metadata(packs.join("1-compacted.mp3"))
                .expect("stat compacted pack")
                .len(),
            chunk_size * num_ranges
        );
        assert!(
            ticks >= 1,
            "expected concurrent Tokio timer to advance during multi-MB compaction, got 0 ticks"
        );
        assert!(
            max_gap < Duration::from_millis(100),
            "Tokio worker stalled for {:?} during multi-MB compaction",
            max_gap
        );
        std::fs::remove_dir_all(&dir).expect("clean up");
    }
}
