import threading
import uuid
from concurrent.futures import ThreadPoolExecutor

import pytest

from conftest import login
from qr_encoding import print_token


def gate_login(module, monkeypatch, name):
    gate, variable = module.GATE_ACCOUNTS[name]
    password = 'synthetic-gate-password-not-for-deployment'
    monkeypatch.setenv(variable, password)
    browser = module.app.test_client()
    reply = browser.post('/api/login', json={'username': name, 'password': password})
    assert reply.status_code == 200 and reply.json['role'] == 'staff'
    assert reply.json['assigned_gate'] == gate
    assert browser.get('/api/me').json['assigned_gate'] == gate
    return browser, {'X-CSRF': reply.json['csrf']}, gate


@pytest.mark.parametrize('name', ['gate_a', 'gate_b', 'vip_gate'])
def test_gate_accounts_are_bound_and_cannot_administer(module, monkeypatch, name):
    browser, headers, gate = gate_login(module, monkeypatch, name)
    other = next(value for value in module.GATES if value != gate)
    assert browser.post('/api/scan', json={'code': module.SAMPLES[0][1], 'gate': other}, headers=headers).status_code == 403
    for path in ['/api/summary', '/api/backup', '/api/tickets/TEST-W-0001']:
        assert browser.get(path).status_code == 403
    assert browser.post('/api/reset', json={'confirmation': 'RESET TEST DATA'}, headers=headers).status_code == 403
    assert browser.post('/api/scan', json={'code': module.SAMPLES[0][1], 'gate': gate}, headers=headers).status_code == 400
    assert browser.post('/api/scan', json={'code': module.SAMPLES[0][1], 'gate': gate, 'request_id': str(uuid.uuid4())}, headers=headers).json['result'] == 'ACCESS GRANTED'
    admin, _ = login(module)
    assert admin.get('/api/summary').json['stats']['checked_in'] == 3


@pytest.mark.parametrize('policy', ['all', 'general_and_vip', 'split'])
def test_gate_rules_do_not_consume_wrong_gate_tickets(module, monkeypatch, policy):
    monkeypatch.setattr(module, 'GATE_POLICY', policy)
    browser, headers = login(module)
    # One independent sample of every type at each gate; no repeated issued code.
    candidates = [sample for sample in module.TEST20_SAMPLES if sample['state'] == 'unused']
    for index, sample in enumerate(candidates):
        gate = module.GATES[index % len(module.GATES)]
        accepted = (policy == 'all' or
                    (gate == 'VIP GATE' and sample['kind'].startswith('VIP ')) or
                    (gate != 'VIP GATE' and
                     (sample['kind'] == ('WHITE' if gate == 'GATE A' else 'MAIN') if policy == 'split'
                      else sample['kind'] in ('WHITE', 'MAIN'))))
        result = browser.post('/api/scan', headers=headers, json={'code': sample['token'], 'gate': gate}).json
        assert result['result'] == ('ACCESS GRANTED' if accepted else 'ACCESS DENIED')
        if not accepted:
            assert result['reason'] == 'WRONG GATE'
            assert result['ticket']['status'] == 'unused'
            assert result['ticket']['first_time'] is None


def test_exact_request_replays_without_another_audit_or_first_entry_change(module):
    browser, headers = login(module)
    request_id = str(uuid.uuid4())
    token = module.SAMPLES[0][1]
    body = {'code': token, 'gate': 'GATE A', 'request_id': request_id}
    first = browser.post('/api/scan', json=body, headers=headers).json
    replay = browser.post('/api/scan', json={**body, 'code': print_token(token)}, headers=headers).json
    assert first['result'] == replay['result'] == 'ACCESS GRANTED'
    assert not first['replayed'] and replay['replayed']
    assert replay['request_id'] == request_id and first['ticket'] == replay['ticket']
    assert len(browser.get('/api/summary').json['logs']) == 1
    another = browser.post('/api/scan', json={**body, 'request_id': str(uuid.uuid4())}, headers=headers).json
    assert another['result'] == 'ALREADY SCANNED' and not another['replayed']
    assert another['ticket'] == first['ticket']


def test_request_id_cannot_be_reused_for_a_different_ticket_gate_or_operator(module):
    browser, headers = login(module)
    body = {'code': module.SAMPLES[0][1], 'gate': 'GATE A', 'request_id': str(uuid.uuid4())}
    assert browser.post('/api/scan', json=body, headers=headers).status_code == 200
    for changed in [{'code': module.SAMPLES[1][1]}, {'gate': 'GATE B'}]:
        assert browser.post('/api/scan', json={**body, **changed}, headers=headers).status_code == 409
    staff, staff_headers = login(module, 'staff')
    assert staff.post('/api/scan', json=body, headers=staff_headers).status_code == 409
    assert browser.post('/api/scan', json={**body, 'request_id': 'invalid'}, headers=headers).status_code == 400
    assert len(browser.get('/api/summary').json['logs']) == 1


@pytest.mark.parametrize('same_request', [True, False])
def test_same_request_concurrent_retries_have_one_checkin_and_one_audit(module, same_request):
    count = 8
    barrier = threading.Barrier(count)
    body = {'code': module.SAMPLES[0][1], 'gate': 'GATE A', 'request_id': str(uuid.uuid4())}
    def scan(_):
        browser, headers = login(module)
        barrier.wait(timeout=20)
        response = browser.post('/api/scan', json=body if same_request else {**body, 'request_id': str(uuid.uuid4())}, headers=headers)
        assert response.status_code == 200
        return response.json
    with ThreadPoolExecutor(max_workers=count) as pool:
        results = list(pool.map(scan, range(count)))
    assert sum(item['result'] == 'ACCESS GRANTED' for item in results) == (count if same_request else 1)
    assert sum(not item['replayed'] for item in results) == (1 if same_request else count)
    browser, _ = login(module)
    assert len(browser.get('/api/summary').json['logs']) == (1 if same_request else count)


def test_legacy_gate_alias_and_reset_clear_request_history(module):
    browser, headers = login(module)
    body = {'code': module.SAMPLES[0][1], 'gate': 'CC GATE', 'request_id': str(uuid.uuid4())}
    reply = browser.post('/api/scan', json=body, headers=headers).json
    assert reply['gate'] == reply['ticket']['first_gate'] == 'VIP GATE'
    assert browser.post('/api/reset', json={'confirmation': 'RESET TEST DATA'}, headers=headers).status_code == 200
    again = browser.post('/api/scan', json=body, headers=headers).json
    assert not again['replayed'] and again['result'] == 'ACCESS GRANTED'


def test_postgresql_same_request_race_is_idempotent(module, monkeypatch, tmp_path):
    pgserver = pytest.importorskip('pgserver')
    server = pgserver.get_server(tmp_path / 'request-race-pg', cleanup_mode='stop')
    try:
        monkeypatch.setattr(module, 'DATABASE_URL', server.get_uri())
        module.init_db()
        test_same_request_concurrent_retries_have_one_checkin_and_one_audit(module, True)
        browser, headers = login(module)
        assert browser.post('/api/reset', json={'confirmation': 'RESET TEST DATA'}, headers=headers).status_code == 200
        test_same_request_concurrent_retries_have_one_checkin_and_one_audit(module, False)
    finally:
        server.cleanup()


def test_used_or_cancelled_ticket_is_rejected_before_wrong_gate_directions(module, monkeypatch):
    monkeypatch.setattr(module, 'GATE_POLICY', 'general_and_vip')
    browser, headers = login(module)
    for index, reason in [(4, 'ALREADY USED'), (5, 'CANCELLED')]:
        result = browser.post('/api/scan', headers=headers,
                              json={'code': module.SAMPLES[index][1], 'gate': 'VIP GATE'}).json
        assert result['reason'] == reason
