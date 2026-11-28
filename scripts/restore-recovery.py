#!/usr/bin/env python3
"""Restore an owner-encrypted Sapiens bundle into explicit empty targets.

No target is erased on success or failure. A failed import requires an operator
 to inspect/discard that isolated target before retrying with a new empty one.
"""
import argparse
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile
import uuid

SHA = re.compile(r'[a-f0-9]{64}')


def require(ok, code):
    if not ok:
        raise ValueError(code)


def digest(path):
    h = hashlib.sha256()
    with open(path, 'rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(block)
    return h.hexdigest()


def keys(value, expected):
    require(isinstance(value, dict) and set(value) == set(expected.split()), 'invalid_metadata_fields')


def load_deletion_overlay(path):
    if path is None:
        return []
    try:
        value = json.loads(path.read_text())
    except (OSError, UnicodeError, json.JSONDecodeError):
        raise ValueError('invalid_deletion_overlay')
    keys(value, 'format exportedAt entries')
    require(value['format'] == 'sapiens-deletion-overlay-v1' and isinstance(value['entries'], list), 'invalid_deletion_overlay')
    require(dt.datetime.fromisoformat(value['exportedAt'].replace('Z', '+00:00')).tzinfo is not None, 'invalid_deletion_overlay_time')
    identities = set()
    for entry in value['entries']:
        keys(entry, 'targetKind targetId scope deletedAt')
        require(entry['targetKind'] in ('memory', 'document'), 'invalid_deletion_target')
        identity = str(uuid.UUID(entry['targetId']))
        require((entry['targetKind'], identity) not in identities, 'duplicate_deletion_target')
        identities.add((entry['targetKind'], identity))
        require(isinstance(entry['scope'], str) and 0 < len(entry['scope']) <= 240 and '\0' not in entry['scope'], 'invalid_deletion_scope')
        require(dt.datetime.fromisoformat(entry['deletedAt'].replace('Z', '+00:00')).tzinfo is not None, 'invalid_deletion_time')
    return value['entries']


def sql_text(value):
    return "'" + value.replace("'", "''") + "'"


def apply_missing_migrations(psql, query):
    root = Path(__file__).resolve().parents[1]
    migrations = sorted(path for path in (root / 'migrations').iterdir()
                        if re.fullmatch(r'[0-9]+_[a-z0-9_-]+\.sql', path.name))
    query('CREATE TABLE IF NOT EXISTS schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())')
    applied = set(json.loads(query("SELECT coalesce(json_agg(name),'[]'::json) FROM schema_migrations")))
    installed = []
    for migration in migrations:
        if migration.name in applied:
            continue
        sql = migration.read_text()
        statement = ('BEGIN;\n' + sql + '\nINSERT INTO schema_migrations(name) VALUES (' + sql_text(migration.name) +
                     ') ON CONFLICT(name) DO NOTHING;\nCOMMIT;')
        result = subprocess.run(psql, input=statement.encode(), check=False, capture_output=True)
        require(result.returncode == 0, 'recovery_migration_failed')
        installed.append(migration.name)
    return installed


def physical_key(value):
    require(isinstance(value, str) and value and not value.startswith('/') and '\\' not in value and '\0' not in value, 'invalid_blob_key')
    # JavaScript's non-Unicode regexp replaces each UTF-16 code unit separately.
    units = value.encode('utf-16-le', errors='surrogatepass')
    result = ''.join(chr(n) if n < 128 and re.fullmatch(r'[a-zA-Z0-9/_.-]', chr(n)) else '_'
                     for n in (int.from_bytes(units[i:i+2], 'little') for i in range(0, len(units), 2)))
    require(all(part not in ('', '.', '..') for part in result.split('/')), 'invalid_blob_key')
    return result


def metadata(stage):
    manifest_bytes = (stage / 'manifest.json').read_bytes()
    require(len(manifest_bytes) <= 16 * 1024 * 1024, 'manifest_too_large')
    manifest = json.loads(manifest_bytes)
    bundle = json.loads((stage / 'bundle.json').read_bytes())
    keys(bundle, 'format manifestSha256 encryptedDumpSha256')
    require(bundle['format'] == 'sapiens-recovery-bundle-v1', 'unsupported_bundle')
    require(bundle['manifestSha256'] == hashlib.sha256(manifest_bytes).hexdigest(), 'manifest_hash_mismatch')
    require(bundle['encryptedDumpSha256'] == digest(stage / 'db.dump.gpg'), 'dump_hash_mismatch')
    keys(manifest, 'format createdAt snapshotId serverVersion migrations extensions tableCounts tableHashes originals')
    require(manifest['format'] == 'sapiens-recovery-v1', 'unsupported_manifest')
    require(isinstance(manifest['serverVersion'], str), 'invalid_server_version')
    require(re.fullmatch(r'[a-fA-F0-9]+-[a-fA-F0-9]+-[0-9]+', manifest['snapshotId']), 'invalid_snapshot')
    capture = dt.datetime.fromisoformat(manifest['createdAt'].replace('Z', '+00:00'))
    require(capture.tzinfo is not None, 'invalid_capture_time')
    for item in manifest['migrations']:
        keys(item, 'name appliedAt')
        require(isinstance(item['name'], str), 'invalid_migration')
        require(dt.datetime.fromisoformat(item['appliedAt'].replace('Z', '+00:00')).tzinfo is not None, 'invalid_migration_time')
    for item in manifest['extensions']:
        keys(item, 'name version')
        require(all(isinstance(v, str) for v in item.values()), 'invalid_extension')
    counts, hashes = manifest['tableCounts'], manifest['tableHashes']
    require(isinstance(counts, dict) and isinstance(hashes, dict) and set(counts) == set(hashes), 'invalid_table_metadata')
    for name in counts:
        require(isinstance(name, str) and name and '\0' not in name, 'invalid_table_name')
        require(isinstance(counts[name], str) and re.fullmatch(r'0|[1-9][0-9]*', counts[name]), 'invalid_count')
        require(isinstance(hashes[name], str) and SHA.fullmatch(hashes[name]), 'invalid_table_hash')
    expected = {'bundle.json', 'manifest.json', 'db.dump.gpg'}
    identities, paths = set(), {}
    require(isinstance(manifest['originals'], list), 'invalid_originals')
    for original in manifest['originals']:
        keys(original, 'documentId scope blobKey contentSha256 archivePath bytes')
        identity = str(uuid.UUID(original['documentId']))
        require(identity not in identities, 'duplicate_document')
        identities.add(identity)
        require(isinstance(original['scope'], str), 'invalid_scope')
        sha = original['contentSha256']
        require(isinstance(sha, str) and SHA.fullmatch(sha), 'invalid_original_hash')
        require(original['archivePath'] == 'originals/' + hashlib.sha256(original['blobKey'].encode()).hexdigest(), 'invalid_original_path')
        require(type(original['bytes']) is int and original['bytes'] >= 0, 'invalid_original_size')
        file = stage / original['archivePath']
        require(file.is_file() and file.stat().st_size == original['bytes'] and digest(file) == sha, 'original_integrity_failed')
        key = physical_key(original['blobKey'])
        require(key not in paths or paths[key][0] == sha, 'conflicting_blob_alias')
        paths[key] = (sha, original['archivePath'])
        expected.add(original['archivePath'])
    require({str(p.relative_to(stage)) for p in stage.rglob('*') if p.is_file()} == expected, 'unexpected_archive_files')
    return manifest, paths, capture


def unpack(archive, stage, limit):
    total, seen = 0, set()
    with tarfile.open(archive, 'r:') as tar:
        for entry in tar:
            if entry.isdir() and entry.name.rstrip('/') == 'originals':
                continue
            name = entry.name
            require(name in ('bundle.json', 'manifest.json', 'db.dump.gpg') or re.fullmatch(r'originals/[a-f0-9]{64}', name), 'unsafe_archive_path')
            require(entry.isfile() and name not in seen, 'unsafe_archive_entry')
            seen.add(name)
            total += entry.size
            require(total <= limit, 'archive_size_limit')
            if name in ('bundle.json', 'manifest.json'):
                require(entry.size <= 16 * 1024 * 1024, 'metadata_size_limit')
            target = stage / name
            target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            with tar.extractfile(entry) as source, open(target, 'xb') as output:
                for block in iter(lambda: source.read(1024 * 1024), b''):
                    output.write(block)
    require({'bundle.json', 'manifest.json', 'db.dump.gpg'} <= seen, 'incomplete_archive')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('archive', type=Path)
    for name in ('gpg-home', 'database-container', 'database', 'user', 'confirm-restore'):
        parser.add_argument('--' + name, required=True)
    parser.add_argument('--blob-dir', required=True, type=Path)
    parser.add_argument('--report', required=True, type=Path)
    parser.add_argument('--deletion-overlay', type=Path, help='Current minimal erasure ledger exported independently of this archive')
    parser.add_argument('--max-bytes', type=int, default=10 * 1024**3)
    args = parser.parse_args()
    started = dt.datetime.now(dt.timezone.utc)
    require(args.confirm_restore == args.database, 'explicit_confirmation_required')
    for name in (args.database_container, args.database, args.user):
        require(re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_.-]*', name), 'invalid_target_identifier')
    require(not args.report.exists(), 'report_already_exists')
    require(args.blob_dir.is_dir() and not args.blob_dir.is_symlink() and not any(args.blob_dir.iterdir()), 'blob_target_not_empty')
    require(args.max_bytes > 0, 'invalid_size_limit')
    deletion_overlay = load_deletion_overlay(args.deletion_overlay)
    docker = ['docker', 'exec', '-i', args.database_container]
    psql = docker + ['psql', '-XqAt', '--username=' + args.user, '--dbname=' + args.database, '-v', 'ON_ERROR_STOP=1']
    def query(sql):
        return subprocess.run(psql + ['-c', sql], check=True, capture_output=True).stdout.decode().strip()
    require(query("SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','S','f')") == '0', 'database_target_not_empty')
    gpg = ['gpg', '--homedir', args.gpg_home, '--batch', '--no-tty', '--decrypt']
    with tempfile.TemporaryDirectory(prefix='sapiens-restore-') as temporary:
        stage = Path(temporary) / 'stage'
        stage.mkdir(mode=0o700)
        tar_path = Path(temporary) / 'bundle.tar'
        # Bound plaintext output while decrypting; never extract untrusted paths.
        with open(tar_path, 'xb') as output, open(os.devnull, 'wb') as errors:
            process = subprocess.Popen(gpg + [str(args.archive)], stdout=subprocess.PIPE, stderr=errors)
            size = 0
            try:
                for block in iter(lambda: process.stdout.read(1024 * 1024), b''):
                    size += len(block)
                    require(size <= args.max_bytes + 32 * 1024**2, 'archive_size_limit')
                    output.write(block)
                require(process.wait() == 0, 'archive_decryption_failed')
            finally:
                if process.poll() is None:
                    process.kill()
                process.wait()
                process.stdout.close()
        unpack(tar_path, stage, args.max_bytes)
        manifest, paths, capture = metadata(stage)
        with open(os.devnull, 'wb') as errors:
            decrypt = subprocess.Popen(gpg + [str(stage / 'db.dump.gpg')], stdout=subprocess.PIPE, stderr=errors)
            restore = subprocess.Popen(docker + ['pg_restore', '--exit-on-error', '--single-transaction', '--no-owner', '--no-privileges', '--username=' + args.user, '--dbname=' + args.database], stdin=decrypt.stdout, stdout=errors, stderr=errors)
            decrypt.stdout.close()
            restore_code = restore.wait()
            decrypt_code = decrypt.wait()
            require(restore_code == 0 and decrypt_code == 0, 'database_restore_failed')
        tables = json.loads(query("SELECT coalesce(json_agg(tablename ORDER BY tablename),'[]'::json) FROM pg_tables WHERE schemaname='public'"))
        require(set(tables) == set(manifest['tableCounts']), 'restored_table_set_mismatch')
        for name in tables:
            quoted = '"' + name.replace('"', '""') + '"'
            require(query('SELECT count(*) FROM public.' + quoted) == manifest['tableCounts'][name], 'restored_count_mismatch')
            h = hashlib.sha256()
            with open(os.devnull, 'wb') as errors:
                process = subprocess.Popen(psql + ['-c', "SET TIME ZONE 'UTC'; SELECT row_to_json(t)::text FROM public." + quoted + ' t ORDER BY row_to_json(t)::text COLLATE "C"'], stdout=subprocess.PIPE, stderr=errors)
                for block in iter(lambda: process.stdout.read(1024 * 1024), b''):
                    h.update(block)
                code = process.wait()
                process.stdout.close()
                require(code == 0 and h.hexdigest() == manifest['tableHashes'][name], 'restored_table_hash_mismatch')
        references = json.loads(query("SELECT coalesce(json_agg(json_build_object('documentId',id,'scope',scope,'blobKey',blob_key,'contentSha256',trim(content_sha256)) ORDER BY id),'[]'::json) FROM documents"))
        expected_references = [{key: item[key] for key in ('documentId', 'scope', 'blobKey', 'contentSha256')} for item in manifest['originals']]
        require(sorted(references, key=lambda item: item['documentId']) == sorted(expected_references, key=lambda item: item['documentId']), 'restored_document_references_mismatch')
        migrations_applied = apply_missing_migrations(psql, query) if deletion_overlay else []
        for entry in deletion_overlay:
            target = entry['targetId']
            scope = sql_text(entry['scope'])
            target_kind = entry['targetKind']
            if target_kind == 'document':
                query('UPDATE document_versions SET status=\'tombstone\',tombstoned_at=clock_timestamp() WHERE document_id=\'' + target + "'::uuid AND scope=" + scope)
                query('UPDATE document_version_chunks SET text_content=NULL,locator=\'{}\'::jsonb WHERE document_id=\'' + target + "'::uuid")
                query('DELETE FROM documents WHERE id=\'' + target + "'::uuid AND scope=" + scope)
            else:
                query('DELETE FROM memory_items WHERE id=\'' + target + "'::uuid AND scope=" + scope)
            action = 'forget_document' if target_kind == 'document' else 'forget'
            original_status = 'removed' if target_kind == 'document' else 'not_applicable'
            deleted_at = sql_text(entry['deletedAt'])
            query("INSERT INTO deletion_operations(target_kind,target_id,scope,actor_client,current_store_status,original_status,backup_status,requested_at,completed_at) VALUES(" +
                  sql_text(target_kind) + ",\x27" + target + "\x27::uuid," + scope + ",'recovery_overlay','complete'," +
                  sql_text(original_status) + ",'retained_until_expiry'," + deleted_at + "::timestamptz," + deleted_at + "::timestamptz) ON CONFLICT(target_kind,target_id) DO NOTHING")
            query('INSERT INTO memory_audit(actor_client,action,target_id,metadata) VALUES(\'recovery_overlay\',' + sql_text(action) +
                  ',\x27' + target + "\x27::uuid,jsonb_build_object('scope'," + scope + ",'source','deletion_overlay'))")
        if deletion_overlay:
            references_after_overlay = json.loads(query("SELECT coalesce(json_agg(json_build_object('documentId',id,'blobKey',blob_key) ORDER BY id),'[]'::json) FROM documents"))
            live_blob_keys = {physical_key(item['blobKey']) for item in references_after_overlay}
            paths = {key: item for key, item in paths.items() if key in live_blob_keys}
        # Resolve only paths validated above; target was required empty, no replacement.
        for key, (sha, archive_path) in paths.items():
            destination = args.blob_dir / key
            destination.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            require(all(not parent.is_symlink() for parent in destination.parents), 'unsafe_blob_target')
            with open(stage / archive_path, 'rb') as source, open(destination, 'xb') as output:
                for block in iter(lambda: source.read(1024 * 1024), b''):
                    output.write(block)
                output.flush()
                os.fsync(output.fileno())
            require(digest(destination) == sha, 'restored_original_hash_mismatch')
        completed = dt.datetime.now(dt.timezone.utc)
        report = {'format': 'sapiens-restore-result-v1', 'status': 'verified', 'archiveSha256': digest(args.archive), 'capturedAt': manifest['createdAt'], 'restoredAt': completed.isoformat(), 'restoreDurationSeconds': (completed-started).total_seconds(), 'snapshotAgeSeconds': (completed-capture).total_seconds(), 'tablesVerified': len(tables), 'documentsVerified': len(references_after_overlay) if deletion_overlay else len(manifest['originals']), 'physicalOriginalsVerified': len(paths), 'deletionOverlayEntriesApplied': len(deletion_overlay), 'deletionOverlaySha256': digest(args.deletion_overlay) if args.deletion_overlay else None, 'migrationsAppliedAfterSnapshot': migrations_applied, 'initialTargetsEmpty': True}
        with open(args.report, 'x') as output:
            json.dump(report, output, indent=2)
            output.write('\n')
        print(json.dumps(report))


if __name__ == '__main__':
    os.umask(0o077)
    try:
        main()
    except (ValueError, OSError, subprocess.SubprocessError, KeyError, TypeError, tarfile.TarError):
        print('Recovery failed; inspect the isolated target before retrying. No target was deleted.', file=sys.stderr)
        sys.exit(1)
