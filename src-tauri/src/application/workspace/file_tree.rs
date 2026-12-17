//! Bounded, read-only directory enumeration for the Files inspector.
//! Only ignore policy files are read. Leaf entries supply names and types, not contents.

use std::ffi::OsStr;
use std::io;
use std::path::Path;

use cap_fs_ext::DirExt;
use cap_std::fs::Dir;
use ignore::gitignore::{Gitignore, GitignoreBuilder};
use nexora_os_exec::{private_store_path, sensitive_write_path, user_denied_workspace_path};
use serde::Serialize;

use crate::application::project_dir::{rules_verdict_with_budget, IgnoreRules};
use crate::application::prompt_context::{
    io::{ignore_rules, open_absolute, path_label, read_at},
    secret_free,
};

const MAX_FILES: usize = 1024;
const MAX_ENTRIES: usize = 8192;
const MAX_DEPTH: usize = 16;
const MAX_GITIGNORE_BYTES: u64 = 64 * 1024;
const MAX_TOTAL_GITIGNORE_BYTES: usize = 256 * 1024;
const MAX_GITIGNORE_LINES: usize = 512;
const MAX_NEXORAIGNORE_WORK: usize = 2_000_000;

#[derive(Debug, Default, Serialize)]
pub(crate) struct WorkspaceFileTree {
    /// Relative paths, using forward slashes regardless of the host OS.
    pub files: Vec<String>,
    /// Bounds or unreadable entries prevented a complete listing.
    pub truncated: bool,
    /// Complete empty listing with at least one user Gitignore exclusion.
    pub all_ignored: bool,
}

/// Walk the resolved workspace only. Use the same no-follow directory opens,
/// safe path labels and private-file rules as the prompt-context reader.
pub(crate) fn list_workspace_files(root: &Path) -> Option<WorkspaceFileTree> {
    if private_store_path(root) {
        return None;
    }
    let dir = open_absolute(root).ok()?;
    let mut scan = Scan {
        root,
        rules: ignore_rules(&dir).ok()?,
        tree: WorkspaceFileTree::default(),
        entries_left: MAX_ENTRIES,
        ignore_bytes_left: MAX_TOTAL_GITIGNORE_BYTES,
        nexora_work_left: MAX_NEXORAIGNORE_WORK,
        gitignored: false,
    };
    scan.directory(&dir, Path::new(""), &mut Vec::new(), 0);
    scan.tree.files.sort_unstable();
    scan.tree.all_ignored = scan.gitignored && !scan.tree.truncated && scan.tree.files.is_empty();
    Some(scan.tree)
}

struct Scan<'a> {
    root: &'a Path,
    rules: IgnoreRules,
    tree: WorkspaceFileTree,
    entries_left: usize,
    ignore_bytes_left: usize,
    nexora_work_left: usize,
    gitignored: bool,
}

impl Scan<'_> {
    fn directory(
        &mut self,
        dir: &Dir,
        relative: &Path,
        ignores: &mut Vec<Gitignore>,
        depth: usize,
    ) {
        let previous = ignores.len();
        match self.gitignore(dir, relative) {
            Ok(Some(matcher)) => ignores.push(matcher),
            Ok(None) => {}
            Err(()) => {
                self.tree.truncated = true;
                return;
            }
        }
        self.entries(dir, relative, ignores, depth);
        ignores.truncate(previous);
    }

    fn entries(&mut self, dir: &Dir, relative: &Path, ignores: &mut Vec<Gitignore>, depth: usize) {
        let Ok(entries) = dir.entries() else {
            self.tree.truncated = true;
            return;
        };
        for entry in entries {
            if self.entries_left == 0 || self.tree.files.len() == MAX_FILES {
                self.tree.truncated = true;
                break;
            }
            self.entries_left -= 1;
            let Ok(entry) = entry else {
                self.tree.truncated = true;
                continue;
            };
            let name = entry.file_name();
            if hard_skip(&name) {
                continue;
            }
            let Ok(kind) = entry.file_type() else {
                self.tree.truncated = true;
                continue;
            };
            if !kind.is_file() && !kind.is_dir() {
                continue;
            }
            let path = relative.join(&name);
            let Some(label) = path_label(&path) else {
                continue;
            };
            if self.excluded(&path, &label, kind.is_dir(), ignores) {
                continue;
            }
            if kind.is_file() {
                self.tree.files.push(label);
            } else if depth < MAX_DEPTH {
                if let Ok(child) = dir.open_dir_nofollow(&name) {
                    self.directory(&child, &path, ignores, depth + 1);
                } else {
                    self.tree.truncated = true;
                }
            } else {
                self.tree.truncated = true;
            }
        }
    }

    fn excluded(&mut self, path: &Path, label: &str, is_dir: bool, ignores: &[Gitignore]) -> bool {
        if sensitive_write_path(path)
            || private_store_path(&self.root.join(path))
            || secret_free(label) != label
        {
            return true;
        }
        // Like the existing folder preview, prune every directory ignored by
        // Nexora policy rather than entering it for descendant exceptions.
        match rules_verdict_with_budget(&self.rules, label, is_dir, &mut self.nexora_work_left) {
            Some(true) => return true,
            Some(false) => {}
            None => {
                self.tree.truncated = true;
                return true;
            }
        }
        let git_match = ignores
            .iter()
            .rev()
            .map(|matcher| matcher.matched(path, is_dir))
            .find(|verdict| !verdict.is_none())
            .is_some_and(|verdict| verdict.is_ignore());
        self.gitignored |= git_match;
        git_match
    }

    fn gitignore(&mut self, dir: &Dir, relative: &Path) -> Result<Option<Gitignore>, ()> {
        let name = OsStr::new(".gitignore");
        let size = match dir.symlink_metadata(name) {
            Ok(meta) if !meta.is_file() => return Ok(None), // Git doesn't follow ignore symlinks.
            Ok(meta) => meta.len(),
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err(()),
        };
        // Reserve the read limit up front (including the reader's sentinel byte).
        // Decode/recheck/partial I/O failures still consume that allowance.
        let available = self.ignore_bytes_left.checked_sub(1).ok_or(())?;
        let limit = MAX_GITIGNORE_BYTES.min(size).min(available as u64);
        let reservation = usize::try_from(limit + 1).map_err(|_| ())?;
        self.ignore_bytes_left -= reservation;
        let text = read_at(dir, name, limit).map_err(|_| ())?;
        self.ignore_bytes_left += reservation - text.len();
        let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
        let mut builder = GitignoreBuilder::new(relative);
        for (index, line) in text.lines().enumerate() {
            if index == MAX_GITIGNORE_LINES {
                return Err(());
            }
            // Ignore malformed patterns, as Git does; do not expose their text.
            let _ = builder.add_line(None, line);
        }
        let matcher = builder.build().map_err(|_| ())?;
        Ok((!matcher.is_empty()).then_some(matcher))
    }
}

fn hard_skip(name: &OsStr) -> bool {
    user_denied_workspace_path(Path::new(name))
        || [
            ".git",
            ".nexora",
            "node_modules",
            "target",
            "dist",
            "dist-ssr",
            "build",
            "out",
            ".venv",
            "venv",
            "__pycache__",
            ".cache",
            ".turbo",
            ".next",
            ".nuxt",
            "coverage",
        ]
        .iter()
        .any(|item| name.eq_ignore_ascii_case(item))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::application::workspace::{
        list_roots, register_root, resolve_workspace_read_identity, strip_verbatim, tests::temp_dir,
    };

    fn write(root: &Path, name: &str, text: &str) {
        let file = root.join(name);
        std::fs::create_dir_all(file.parent().expect("file has parent")).expect("create fixture");
        std::fs::write(file, text).expect("write fixture");
    }

    #[test]
    fn gitignore_matches_nested_rules_negation_anchors_and_globs() {
        let root = temp_dir();
        write(
            &root,
            ".gitignore",
            "*.log\n!/root.log\n/root-only\nignored/\n!ignored/keep.md\n**/draft[0-9].md\n",
        );
        write(&root, "src/.gitignore", "!keep.log\n/private/\n");
        for name in [
            "root.log",
            "root-only",
            "ignored/keep.md",
            "src/root.log",
            "src/root-only",
            "src/keep.log",
            "src/drop.log",
            "src/private/notes.md",
            "src/deep/draft1.md",
            "src/deep/draft-final.md",
            "src/deep/private/notes.md",
        ] {
            write(&root, name, "");
        }
        let result = list_workspace_files(&root).expect("scan fixtures");
        assert_eq!(
            result.files,
            [
                ".gitignore",
                "root.log",
                "src/.gitignore",
                "src/deep/draft-final.md",
                "src/deep/private/notes.md",
                "src/keep.log",
                "src/root-only"
            ]
        );
        assert!(!result.truncated);
        std::fs::remove_dir_all(root).expect("remove fixture");
    }

    #[test]
    fn distinguishes_a_gitignored_empty_listing_from_a_truly_empty_workspace() {
        let root = temp_dir();
        assert!(
            !list_workspace_files(&root)
                .expect("empty fixture")
                .all_ignored
        );
        write(&root, ".gitignore", "*\n");
        write(&root, "sample.txt", "synthetic");
        let tree = list_workspace_files(&root).expect("ignored fixture");
        assert!(tree.files.is_empty() && !tree.truncated && tree.all_ignored);
        std::fs::remove_dir_all(root).expect("remove fixture");
    }

    #[test]
    fn hard_skips_and_existing_context_denials_cannot_be_unignored() {
        let root = temp_dir();
        write(&root, ".gitignore", "!**\n");
        write(&root, ".nexora/.nexoraignore", "excluded.txt\n");
        for name in [
            ".git/config",
            ".nexora/project.json",
            "src/Node_Modules/dependency.js",
            "src/target/compiled",
            "dist/bundle.js",
            "dist-ssr/bundle.js",
            "build/artifact",
            "src/Out/artifact",
            ".venv/bin/python",
            "venv/bin/python",
            "src/__pycache__/module.pyc",
            ".cache/entry",
            ".turbo/entry",
            ".next/build.js",
            ".nuxt/build.js",
            "src/coverage/index.html",
            ".env",
            ".ssh/metadata",
            "excluded.txt",
            "source.rs",
        ] {
            write(&root, name, "");
        }
        let result = list_workspace_files(&root).expect("scan fixtures");
        assert_eq!(result.files, [".gitignore", "source.rs"]);
        assert!(!result.truncated);
        std::fs::remove_dir_all(root).expect("remove fixture");
    }

    #[test]
    fn active_workspace_ancestors_do_not_filter_relative_file_names() {
        let parent = strip_verbatim(temp_dir());
        let fallback = strip_verbatim(temp_dir());
        let root = parent.join(".env-project/source");
        write(&root, "visible.txt", "fixture");
        write(&root, ".env.fixture", "");
        write(&root, "src/key.pem", "");
        let db = crate::infrastructure::database::in_memory_database();
        assert_eq!(register_root(&db, root.to_str().unwrap()).unwrap(), root);
        let listed = list_roots(&db, &fallback);
        assert!(listed.configured);
        let scoped = resolve_workspace_read_identity(&db, &fallback, &listed.active).unwrap();
        assert_eq!(scoped, root);
        assert_eq!(
            list_workspace_files(&scoped).unwrap().files,
            ["visible.txt"]
        );
        std::fs::remove_dir_all(parent).unwrap();
        std::fs::remove_dir_all(fallback).unwrap();
    }

    #[test]
    fn protected_name_is_pruned_before_opening_a_directory() {
        assert!(hard_skip(OsStr::new("FOR HUMAN DO NOT OPEN TIS")));
        assert!(!hard_skip(OsStr::new("unrelated fixture")));
        assert!(
            list_workspace_files(Path::new("/synthetic/for human do not open tis/subdir"))
                .is_none()
        );
    }

    #[test]
    fn invalid_encoding_consumes_the_shared_ignore_budget() {
        let root = temp_dir();
        let dir = open_absolute(&root).unwrap();
        let mut scan = Scan {
            root: &root,
            rules: IgnoreRules::default(),
            tree: WorkspaceFileTree::default(),
            entries_left: MAX_ENTRIES,
            ignore_bytes_left: 8,
            nexora_work_left: MAX_NEXORAIGNORE_WORK,
            gitignored: false,
        };
        std::fs::write(root.join(".gitignore"), [0xff; 3]).unwrap();
        for remaining in [4, 0] {
            assert!(scan.gitignore(&dir, Path::new("")).is_err());
            assert_eq!(scan.ignore_bytes_left, remaining);
        }
        write(&root, ".gitignore", "*.log");
        assert!(scan.gitignore(&dir, Path::new("")).is_err());
        drop(dir);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn reports_a_bounded_partial_result() {
        let root = temp_dir();
        for index in 0..=MAX_FILES {
            write(&root, &format!("file{index:04}.txt"), "");
        }
        let result = list_workspace_files(&root).expect("scan fixtures");
        assert_eq!(result.files.len(), MAX_FILES);
        assert!(result.truncated);
        assert!(result.files.windows(2).all(|pair| pair[0] < pair[1]));
        std::fs::remove_dir_all(root).expect("remove fixture");
    }
}
