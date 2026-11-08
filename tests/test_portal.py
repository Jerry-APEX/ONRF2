import hashlib
import json
import threading
import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor

import pytest
from conftest import login


def test_original_eight_payload_mappings_are_unchanged(module):
    encoded = json.dumps(module.SAMPLES, separators=(',', ':')).encode()
    assert hashlib.sha256(encoded).hexdigest() == '77dc0468b3f2c6c33af8407a1870edab3783aab3e3baee7501baf67a5beb14bb'


def test_production_mode_requires_persistent_postgresql(module):
    environment = dict(os.environ, APP_MODE='production', DATABASE_URL='')
    result = subprocess.run([sys.executable, '-c', 'import app'], env=environment, capture_output=True, text=True)
    assert result.returncode != 0
    assert 'Production requires persistent PostgreSQL' in result.stderr


def test_known_legacy_entries_migrate_without_editing_the_original_table(module):
    with module.connect() as db:
        db.execute(f'DELETE FROM {module.TICKETS}')
        db.execute('DROP TABLE onrf2_test_meta')
        db.execute('CREATE TABLE tickets(serial TEXT,code_hash TEXT,kind TEXT,status TEXT,first_time TEXT,first_gate TEXT,first_user TEXT)')
        db.execute('CREATE TABLE scans(id INTEGER PRIMARY KEY,time TEXT,serial TEXT,outcome TEXT,gate TEXT,operator TEXT)')
        sample = module.SAMPLES[0]
        db.execute("INSERT INTO tickets VALUES (?,?,?,'used','2026-10-14T10:00:00+00:00','GATE B','original-staff')", (sample[0],module.hashed(sample[1]),sample[2]))
        db.execute("INSERT INTO tickets VALUES ('NON-TEST-RECORD','unrelated-hash','PRIVATE','unused',NULL,NULL,NULL)")
        db.execute("INSERT INTO scans VALUES (1,'2026-10-14T10:00:00+00:00',?,'ACCESS GRANTED','GATE B','original-staff')", (sample[0],))
    module.init_db()
    module.init_db()
    with module.connect() as db:
        row = db.execute(f'SELECT * FROM {module.TICKETS} WHERE serial=?', (sample[0],)).fetchone()
        assert row['status'] == 'used' and row['first_user'] == 'original-staff'
        assert db.execute('SELECT COUNT(*) AS n FROM tickets').fetchone()['n'] == 2
        assert db.execute(f'SELECT COUNT(*) AS n FROM {module.SCANS}').fetchone()['n'] == 1
        assert db.execute(f'SELECT COUNT(*) AS n FROM {module.TICKETS}').fetchone()['n'] == 24


def test_reset_never_touches_legacy_or_production_tables(module):
    with module.connect() as db:
        db.execute('CREATE TABLE production_tickets (serial TEXT PRIMARY KEY, status TEXT)')
        db.execute("INSERT INTO production_tickets VALUES ('PRODUCTION-UNTOUCHED', 'unused')")
    client, headers = login(module)
    client.post('/api/reset', headers=headers, json={'confirmation':'RESET TEST DATA'})
    with module.connect() as db:
        row = db.execute('SELECT * FROM production_tickets').fetchone()
        assert dict(row) == {'serial':'PRODUCTION-UNTOUCHED', 'status':'unused'}


def test_login_and_role_boundaries(module):
    anonymous = module.app.test_client()
    for path in ['/api/me', '/api/samples', '/api/sample/1', '/api/summary', '/api/backup']:
        assert anonymous.get(path).status_code == 401
    assert anonymous.post('/api/scan', json={'code':'unknown'}).status_code == 401
    assert anonymous.post('/api/login', json={'username':'intruder', 'password':'automated-test-staff-password'}).status_code == 401
    staff, headers = login(module, 'staff')
    assert staff.get('/api/samples').status_code == 200
    assert staff.get('/api/summary').status_code == 403
    assert staff.get('/api/backup').status_code == 403
    assert staff.post('/api/reset', headers=headers, json={'confirmation':'RESET TEST DATA'}).status_code == 403
    assert staff.post('/api/scan', json={'code':module.SAMPLES[0][1]}).status_code == 403
    assert staff.post('/api/logout', headers=headers, json={}).status_code == 200
    assert staff.get('/api/me').status_code == 401


def test_cross_origin_and_login_throttle(module):
    client = module.app.test_client()
    assert client.post('/api/login', headers={'Origin':'https://other.example'}, json={}).status_code == 403
    for _ in range(12):
        assert client.post('/api/login', json={'username':'admin','password':'wrong'}).status_code == 401
    assert client.post('/api/login', json={'username':'admin','password':'wrong'}).status_code == 429


def test_all_eight_samples_and_stats(module):
    client, headers = login(module)
    assert len(client.get('/api/samples').json['samples']) == 8
    expected = ['ACCESS GRANTED'] * 4 + ['ALREADY SCANNED','ACCESS DENIED','ACCESS DENIED','ALREADY SCANNED']
    results = []
    for number, outcome in enumerate(expected, 1):
        response = client.post(f'/api/sample/{number}/scan', json={'gate':'GATE A'}, headers=headers)
        assert response.status_code == 200
        assert response.json['result'] == outcome
        results.append(response.json)
    assert results[5]['reason'] == 'CANCELLED'
    assert results[6]['reason'] == 'INVALID TICKET'
    assert results[7]['ticket'] == results[1]['ticket']
    assert results[4]['ticket']['first_time'] == '2026-10-15T17:00:00+00:00'
    summary = client.get('/api/summary').json
    assert summary['stats'] == {'total':24,'checked_in':6,'unused':16,'rejected':4}
    assert len(summary['logs']) == 8
    assert all('kind' in log and 'operator' in log for log in summary['logs'])


def test_simultaneous_scans_have_exactly_one_winner(module):
    count = 12
    barrier = threading.Barrier(count)
    def scan(index):
        client, headers = login(module, 'staff' if index % 2 else 'admin')
        barrier.wait(timeout=20)
        response = client.post('/api/scan', headers=headers,
                               json={'code':module.SAMPLES[1][1],'gate':module.GATES[index % len(module.GATES)]})
        assert response.status_code == 200
        return response.json
    with ThreadPoolExecutor(max_workers=count) as pool:
        results = list(pool.map(scan, range(count)))
    winners = [result for result in results if result['result'] == 'ACCESS GRANTED']
    assert len(winners) == 1
    assert sum(result['result'] == 'ALREADY SCANNED' for result in results) == count - 1
    assert all(result['ticket'] == winners[0]['ticket'] for result in results)


def test_scan_and_audit_commit_together(module, monkeypatch):
    client, headers = login(module)
    execute = module.Connection.execute
    def failing(self, sql, params=()):
        if sql.startswith('INSERT INTO ' + module.SCANS):
            raise RuntimeError('simulated storage failure')
        return execute(self, sql, params)
    with monkeypatch.context() as scope:
        scope.setattr(module.Connection, 'execute', failing)
        assert client.post('/api/sample/1/scan', headers=headers, json={}).status_code == 503
    response = client.post('/api/sample/1/scan', headers=headers, json={})
    assert response.json['result'] == 'ACCESS GRANTED'


def test_reset_requires_confirmation_and_backup_excludes_raw_tokens(module):
    client, headers = login(module)
    client.post('/api/sample/1/scan', headers=headers, json={})
    assert client.post('/api/reset', headers=headers, json={}).status_code == 400
    data = client.get('/api/backup')
    assert data.status_code == 200
    backup = json.loads(data.data)
    assert backup['mode'] == 'test'
    assert len(backup['tickets']) == 24 and len(backup['scans']) == 1
    assert all(sample[1].encode() not in data.data for sample in module.SAMPLES)
    assert all(sample['token'].encode() not in data.data for sample in module.TEST20_SAMPLES)
    assert client.post('/api/reset', headers=headers, json={'confirmation':'RESET TEST DATA'}).status_code == 200
    assert client.get('/api/summary').json['stats'] == {'total':24,'checked_in':2,'unused':20,'rejected':0}


def test_restart_does_not_reset_entries(module):
    client, headers = login(module)
    first = client.post('/api/sample/1/scan', headers=headers, json={}).json
    module.init_db()
    repeat = client.post('/api/sample/1/scan', headers=headers, json={'gate':'GATE B'}).json
    assert repeat['result'] == 'ALREADY SCANNED'
    assert repeat['ticket'] == first['ticket']


def test_input_validation_and_short_invalid_code(module):
    client, headers = login(module)
    invalid = client.post('/api/scan', headers=headers, json={'code':'x'})
    assert invalid.json['result'] == 'ACCESS DENIED'
    for values in [{'code':''}, {'code':'x'*257}, {'code':[]}, {'code':'abcdefg','gate':'UNLISTED'}]:
        assert client.post('/api/scan', headers=headers, json=values).status_code == 400
    assert client.post('/api/sample/9/scan', headers=headers, json={}).status_code == 404


def test_ui_and_qr_protection(module):
    client, _ = login(module)
    page = client.get('/')
    assert b'lang="en"' in page.data
    assert b'Content-Security-Policy' not in page.data
    assert "frame-ancestors 'none'" in page.headers['Content-Security-Policy']
    assert page.headers['Permissions-Policy'] == 'camera=(self), microphone=()'
    assert all(sample[1].encode() not in page.data for sample in module.SAMPLES)
    script = client.get('/static/app.js')
    assert all(sample[1].encode() not in script.data for sample in module.SAMPLES)
    for number in range(1, 9):
        qr = client.get(f'/api/sample/{number}')
        assert qr.status_code == 200 and qr.mimetype == 'image/png'
        assert qr.data.startswith(b'\x89PNG')


def test_ticket_lookup_is_admin_only_and_lists_history(module):
    staff, staff_headers = login(module, 'staff')
    serial = module.SAMPLES[0][0]
    assert staff.get(f'/api/tickets/{serial}').status_code == 403
    assert staff.post(f'/api/tickets/{serial}/status', headers=staff_headers,
                      json={'status':'cancelled','confirmation':serial}).status_code == 403
    assert module.app.test_client().get(f'/api/tickets/{serial}').status_code == 401
    client, headers = login(module)
    staff.post('/api/scan', headers=staff_headers, json={'code':module.SAMPLES[0][1],'gate':'GATE B'})
    found = client.get(f'/api/tickets/{serial.lower()}').json
    assert found['ticket']['status'] == 'used' and found['ticket']['first_gate'] == 'GATE B'
    assert [scan['outcome'] for scan in found['scans']] == ['ACCESS GRANTED']
    assert 'code_hash' not in found['ticket']
    assert client.get('/api/tickets/NOT-A-TICKET').status_code == 404


def test_cancel_and_reactivate_change_admission_and_are_audited(module):
    client, headers = login(module)
    serial, token = module.SAMPLES[0][0], module.SAMPLES[0][1]
    change = lambda status, confirmation=serial: client.post(
        f'/api/tickets/{serial}/status', headers=headers, json={'status':status,'confirmation':confirmation})
    assert change('cancelled', 'WRONG').status_code == 400
    assert change('used').status_code == 400
    assert client.post(f'/api/tickets/{serial}/status', json={'status':'cancelled','confirmation':serial}).status_code == 403
    assert change('cancelled').json['ticket']['status'] == 'cancelled'
    assert change('cancelled').status_code == 409
    denied = client.post('/api/scan', headers=headers, json={'code':token,'gate':'GATE A'}).json
    assert denied['result'] == 'ACCESS DENIED' and denied['reason'] == 'CANCELLED'
    assert change('unused').json['ticket']['status'] == 'unused'
    assert client.post('/api/scan', headers=headers, json={'code':token,'gate':'GATE A'}).json['result'] == 'ACCESS GRANTED'
    outcomes = [scan['outcome'] for scan in client.get(f'/api/tickets/{serial}').json['scans']]
    assert outcomes == ['ACCESS GRANTED','TICKET REACTIVATED','ACCESS DENIED','TICKET CANCELLED']
    assert client.get('/api/summary').json['stats']['rejected'] == 1


def test_a_used_ticket_keeps_its_first_entry(module):
    client, headers = login(module)
    serial, token = module.SAMPLES[0][0], module.SAMPLES[0][1]
    first = client.post('/api/scan', headers=headers, json={'code':token,'gate':'GATE A'}).json
    for status in ('cancelled', 'unused'):
        response = client.post(f'/api/tickets/{serial}/status', headers=headers, json={'status':status,'confirmation':serial})
        assert response.status_code == 409
    assert client.get(f'/api/tickets/{serial}').json['ticket'] == first['ticket']


def test_racing_cancel_and_scan_have_one_consistent_outcome(module):
    for sample in (0, 1, 2, 3):
        serial, token = module.SAMPLES[sample][0], module.SAMPLES[sample][1]
        client, headers = login(module)
        scanner, scan_headers = login(module, 'staff')
        barrier = threading.Barrier(2)
        def cancel():
            barrier.wait(timeout=20)
            return client.post(f'/api/tickets/{serial}/status', headers=headers,
                               json={'status':'cancelled','confirmation':serial}).status_code
        def scan():
            barrier.wait(timeout=20)
            return scanner.post('/api/scan', headers=scan_headers, json={'code':token,'gate':'GATE A'}).json['result']
        with ThreadPoolExecutor(max_workers=2) as pool:
            cancelling, scanning = pool.submit(cancel), pool.submit(scan)
            cancelled, scanned = cancelling.result(), scanning.result()
        status = client.get(f'/api/tickets/{serial}').json['ticket']['status']
        assert (cancelled, scanned, status) in [(200, 'ACCESS DENIED', 'cancelled'), (409, 'ACCESS GRANTED', 'used')]


def test_backup_with_ticket_status_changes_still_validates(module):
    import ops_backup
    client, headers = login(module)
    serial, token = module.SAMPLES[0][0], module.SAMPLES[0][1]
    for status in ('cancelled', 'unused'):
        client.post(f'/api/tickets/{serial}/status', headers=headers, json={'status':status,'confirmation':serial})
    client.post('/api/scan', headers=headers, json={'code':token,'gate':'GATE A'})
    backup = json.loads(client.get('/api/backup').data)
    assert len(ops_backup.validate_snapshot(backup, 'test')['scans']) == 3
    backup['scans'][0]['serial'] = None
    with pytest.raises(ops_backup.BackupError):
        ops_backup.validate_snapshot(backup, 'test')
