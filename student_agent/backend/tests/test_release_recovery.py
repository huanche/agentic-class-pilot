"""Persist with the candidate and recover using a separately imported release.

Set STUDENT_RELEASE_FALLBACK_ROOT to include the prepared fallback worktree.
The subprocess reads the same database snapshot without running a teaching model.
"""
from copy import deepcopy
import json
import os
from pathlib import Path
import subprocess
import sys
from uuid import uuid4

import pytest
from teaching_behavior_cases import CASES, build_case
from backend.infrastructure import persistence
from backend.teaching import service

ROOT = Path(__file__).resolve().parents[3]
READERS = [ROOT] + ([Path(os.environ['STUDENT_RELEASE_FALLBACK_ROOT'])]
                   if os.environ.get('STUDENT_RELEASE_FALLBACK_ROOT') else [])
CHILD = r'''
import json, sys
from backend.infrastructure import persistence
from backend.teaching import progression, service
session = persistence.restore(sys.argv[1])
before = json.loads(json.dumps(session['dialogue']))
assert progression.normalize(before) == before
view = service.describe_session(session)
if before.get('dialogue_version') == 1:
    assert service.is_continuous(session)
    assert view['continuousDialogue'] is True
if session['phase'] == 'done':
    assert service.current_feedback(session)['summary'] == '已归档反馈'
print(json.dumps({'ok': True, 'flowVersion': before['flow_version']}))
'''


@pytest.mark.parametrize('reader', READERS, ids=lambda p: p.name)
@pytest.mark.parametrize('case', ['legacy', '22', '09', '19', 'postclass'])
def test_candidate_snapshots_survive_release_switch(pg, reader, case):
    if case == 'legacy':
        dialogue = service.new_dialogue([{'id': 'legacy-point', 'title': '旧课', 'content': '旧课程内容'}])
        assert dialogue['flow_version'] == 3
    else:
        spec = next(c for c in CASES if c['id'] == ('49' if case == 'postclass' else case))
        dialogue = build_case(spec)
        if case == '22':
            dialogue["dialogue_version"] = 1
            dialogue.pop("current_task", None)
            point = dialogue['points'][0]
            point['requirements'][0].update(status='demonstrated', evidence='int表示元素类型', studentText='int表示元素类型')
            point['status'] = 'partial'
            point['assessment_history'] = [{'stage': 'recall', 'result': 'partial', 'studentText': 'int表示元素类型'}]
        if case == 'postclass':
            dialogue['postclass_point_id'] = dialogue['points'][1]['id']
    sid = 'release-recovery-' + uuid4().hex
    saved = {'id': sid, 'phase': 'done' if case == 'postclass' else 'discussion',
        'lessonId': 'lesson', 'classroomId': 'room', 'videoRevision': 'revision',
        'context': {'userId': 'student', 'courseId': 'course', 'publication': {'id': 'pub', 'version': 1}},
        'dialogue': deepcopy(dialogue), 'messages': [], 'courses': [], 'preparation': 'ready'}
    if case == 'postclass':
        saved['postclassStage'] = 'remediation'
        saved['feedback'] = {'schemaVersion': 3, 'summary': '已归档反馈'}
    persistence.save(saved, 0)
    env = dict(os.environ, PYTHONPATH=os.pathsep.join([str(reader/'student_agent'), str(reader/'student_agent/backend/tests')]),
               PYTHONIOENCODING='utf-8')
    process = subprocess.run([sys.executable, '-c', CHILD, sid],
        cwd=reader, env=env, capture_output=True, text=True, encoding='utf-8', timeout=45)
    assert process.returncode == 0, process.stderr
    assert json.loads(process.stdout)['ok']
    restored = persistence.restore(sid)
    assert restored['dialogue'] == saved['dialogue']
    assert restored.get('feedback') == saved.get('feedback')
