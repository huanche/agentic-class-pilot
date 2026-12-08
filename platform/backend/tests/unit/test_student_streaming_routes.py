from fastapi import FastAPI
from fastapi.testclient import TestClient
from app.api.routes import student_learning
from app.services import student_learning_gateway as gateway
from app.services.browser_learning_auth import BrowserStudent
import pytest, uuid
import httpx

def app_for(user):
    app=FastAPI()
    app.include_router(student_learning.router)
    app.dependency_overrides[student_learning.browser_student]=lambda:user
    return app

@pytest.mark.parametrize("status", [409,422,503])
def test_stream_upstream_error_is_json(monkeypatch,status):
    user=object(); app=app_for(user)
    async def req(method,path,actor,course_id="",body=None,**kw):
        if method=="GET": return 200,{"courseId":"course"}
        return status,{"detail":{"code":"UPSTREAM","detail":"failed"}}
    monkeypatch.setattr(gateway,"student_request",req)
    monkeypatch.setattr(gateway,"course_access",lambda *_:None)
    with TestClient(app) as c:
        r=c.post("/api/session/s1/commands/stream",json={"commandId":"c1","type":"start_discussion","payload":{}},headers={"x-csrf-token":"x"})
    assert r.status_code==status and r.json()["code"]=="UPSTREAM"

def test_stream_forwards_sse(monkeypatch):
    user=object(); app=app_for(user)
    async def req(method,path,actor,course_id="",body=None,**kw):
        if method=="GET": return 200,{"courseId":"course"}
        return 200,{}
    async def stream(*args,**kw):
        return httpx.Response(200, content=b'event: text_delta\ndata: {"delta":"hi"}\n\n')
    monkeypatch.setattr(gateway,"student_request",req)
    monkeypatch.setattr(gateway,"course_access",lambda *_:None)
    monkeypatch.setattr(gateway,"student_stream",stream)
    with TestClient(app) as c:
        r=c.post("/api/session/s1/commands/stream",json={"commandId":"c1","type":"start_discussion","payload":{}},headers={"x-csrf-token":"x"})
    assert r.status_code==200
    assert r.headers["content-type"]=="text/event-stream; charset=utf-8"
    assert "text_delta" in r.text and r.headers["cache-control"]=="no-store, no-cache, no-transform"

def test_abort_forwards(monkeypatch):
    user=object(); app=app_for(user); calls=[]
    async def req(method,path,actor,course_id="",body=None,**kw):
        calls.append((method,path,body))
        if method=="GET": return 200,{"courseId":"course"}
        return 200,{"commandId":"c1","status":"cancelled"}
    monkeypatch.setattr(gateway,"student_request",req)
    monkeypatch.setattr(gateway,"course_access",lambda *_:None)
    with TestClient(app) as c:
        r=c.post("/api/session/s1/commands/c1/abort",json={},headers={"x-csrf-token":"x"})
    assert r.status_code==200 and r.json()["status"]=="cancelled"
    assert calls[-1][1].endswith("/commands/c1/abort")
