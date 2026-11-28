#!/usr/bin/env python3
"""Read safe aggregate recovery status; never claim a timer is installed."""
import argparse
import datetime as dt
import json
from pathlib import Path
import subprocess

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--status-dir', required=True, type=Path)
parser.add_argument('--restore-report', type=Path)
parser.add_argument('--timer-unit', help='Optional explicit systemd unit to inspect read-only')
args = parser.parse_args()
now = dt.datetime.now(dt.timezone.utc)

def load(path, fields):
    try:
        value = json.loads(path.read_text())
        return {key: value[key] for key in fields if key in value}
    except (OSError, ValueError, TypeError):
        return None

success = load(args.status_dir / 'backup-last-success.json', ['status', 'phase', 'completedAt', 'durationSeconds', 'sha256', 'format'])
attempt = load(args.status_dir / 'backup-last-attempt.json', ['status', 'phase', 'completedAt', 'durationSeconds'])
restore = load(args.restore_report, ['status', 'capturedAt', 'restoredAt', 'restoreDurationSeconds', 'snapshotAgeSeconds', 'tablesVerified', 'documentsVerified', 'archiveSha256']) if args.restore_report else None
age = None
if success:
    try:
        age = (now - dt.datetime.fromisoformat(success['completedAt'].replace('Z', '+00:00'))).total_seconds()
    except (KeyError, ValueError, TypeError):
        pass
schedule = {'state': 'not_inspected', 'template': 'daily 03:30 UTC, randomized delay <= 5 minutes, persistent'}
if args.timer_unit:
    if not args.timer_unit.startswith('sapiens-backup@') or not args.timer_unit.endswith('.timer') or '/' in args.timer_unit:
        parser.error('expected explicit sapiens-backup@<user>.timer')
    try:
        result = subprocess.run(['systemctl', 'show', args.timer_unit, '--property=LoadState,ActiveState,NextElapseUSecRealtime,LastTriggerUSec'], capture_output=True, text=True, timeout=10)
        schedule = dict(line.split('=', 1) for line in result.stdout.splitlines() if '=' in line)
        if result.returncode:
            schedule = {'state': 'unavailable'}
    except (OSError, subprocess.TimeoutExpired):
        schedule = {'state': 'unavailable'}
print(json.dumps({'format': 'sapiens-recovery-status-v1', 'observedAt': now.isoformat(), 'lastAttempt': attempt, 'lastSuccess': success, 'backupAgeSeconds': age, 'freshness': 'unknown' if age is None or age < 0 else ('within_24h_target' if age <= 86400 else 'stale'), 'restoreDrill': restore, 'schedule': schedule, 'targets': {'rpoSeconds': 86400, 'rtoSeconds': 14400}, 'productionRpoRtoMeasured': False}, indent=2))
