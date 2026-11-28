#!/usr/bin/env python3
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import tarfile
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('restore', Path(__file__).resolve().parents[1] / 'scripts/restore-recovery.py')
restore = importlib.util.module_from_spec(spec)
spec.loader.exec_module(restore)


class RestoreValidation(unittest.TestCase):
    def test_legacy_utf16_mapping_and_path_rejection(self):
        self.assertEqual(restore.physical_key('scope/😀/é.txt'), 'scope/__/_.txt')
        for key in ('../escape', '/absolute', 'a//b', 'a/./b', 'a\\b', 'a\0b'):
            with self.assertRaises(ValueError):
                restore.physical_key(key)

    def archive(self, root, name, kind=tarfile.REGTYPE, size=3):
        path = root / 'bundle.tar'
        with tarfile.open(path, 'w') as tar:
            entry = tarfile.TarInfo(name)
            entry.type, entry.size = kind, size
            if kind == tarfile.SYMTYPE:
                entry.linkname = '/outside'
                entry.size = 0
            tar.addfile(entry, io.BytesIO(b'abc') if kind == tarfile.REGTYPE else None)
        return path

    def test_rejects_traversal_links_unexpected_files_and_limits(self):
        for name, kind, limit in (('../outside', tarfile.REGTYPE, 100), ('manifest.json', tarfile.SYMTYPE, 100), ('unknown', tarfile.REGTYPE, 100), ('manifest.json', tarfile.REGTYPE, 2)):
            with self.subTest(name=name, kind=kind), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                stage = root / 'stage'
                stage.mkdir()
                with self.assertRaises(ValueError):
                    restore.unpack(self.archive(root, name, kind), stage, limit)
                self.assertFalse((root.parent / 'outside').exists())

    def test_rejects_duplicate_members(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            path = root / 'bundle.tar'
            with tarfile.open(path, 'w') as tar:
                for _ in range(2):
                    entry = tarfile.TarInfo('manifest.json')
                    entry.size = 2
                    tar.addfile(entry, io.BytesIO(b'{}'))
            stage = root / 'stage'
            stage.mkdir()
            with self.assertRaises(ValueError):
                restore.unpack(path, stage, 100)

    def fixture(self, stage):
        sha = hashlib.sha256(b'original').hexdigest()
        (stage / 'originals').mkdir()
        archive_sha = hashlib.sha256(('legacy/' + sha).encode()).hexdigest()
        (stage / 'originals' / archive_sha).write_bytes(b'original')
        (stage / 'db.dump.gpg').write_bytes(b'ciphertext')
        manifest = dict(format='sapiens-recovery-v1', createdAt='2026-11-23T00:00:00Z', snapshotId='00000001-00000002-1', serverVersion='17', migrations=[], extensions=[], tableCounts={'documents': '1'}, tableHashes={'documents': '0'*64}, originals=[dict(documentId='00000000-0000-4000-8000-000000000001', scope='scope', blobKey='legacy/' + sha, contentSha256=sha, archivePath='originals/' + archive_sha, bytes=8)])
        self.seal(stage, manifest)
        return manifest

    def seal(self, stage, manifest):
        (stage / 'manifest.json').write_text(json.dumps(manifest))
        (stage / 'bundle.json').write_text(json.dumps(dict(format='sapiens-recovery-bundle-v1', manifestSha256=restore.digest(stage / 'manifest.json'), encryptedDumpSha256=restore.digest(stage / 'db.dump.gpg'))))

    def test_manifest_and_original_verification(self):
        with tempfile.TemporaryDirectory() as tmp:
            stage = Path(tmp)
            original = self.fixture(stage)
            manifest, paths, _ = restore.metadata(stage)
            self.assertEqual(manifest, original)
            self.assertEqual(len(paths), 1)
            (stage / original['originals'][0]['archivePath']).write_bytes(b'tampered')
            with self.assertRaises(ValueError):
                restore.metadata(stage)

    def test_dump_tamper_and_extra_file_rejected(self):
        for action in ('dump', 'extra', 'manifest'):
            with self.subTest(action=action), tempfile.TemporaryDirectory() as tmp:
                stage = Path(tmp)
                self.fixture(stage)
                if action == 'dump':
                    (stage / 'db.dump.gpg').write_bytes(b'changed')
                elif action == 'extra':
                    (stage / 'originals' / ('f'*64)).write_bytes(b'extra')
                else:
                    (stage / 'manifest.json').write_text('{}')
                with self.assertRaises(ValueError):
                    restore.metadata(stage)


if __name__ == '__main__':
    unittest.main()
