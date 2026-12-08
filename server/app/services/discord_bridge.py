"""Lightweight Discord Gateway v10 + REST bridge for live VN CALL chat integration.

Uses existing `websockets` + `httpx` dependencies (zero extra packages).
Routes messages from the configured DISCORD_CHANNEL_ID to the connected browser UI
via SSE (/api/discord/events) so Kurisu animates, lip-syncs, and speaks on OBS Virtual
Camera, then posts Kurisu's Vietnamese reply back into Discord.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import random
import re
import sys
import time
import uuid
from typing import Any, AsyncIterator, Dict, List, Optional

import httpx
import websockets
from websockets.exceptions import ConnectionClosed

from app.core.config import (
    get_discord_bot_token,
    get_discord_channel_id,
    is_discord_reply_in_chat_enabled,
)

logger = logging.getLogger(__name__)

DISCORD_API_BASE = "https://discord.com/api/v10"
DISCORD_GATEWAY_URL = "wss://gateway.discord.gg/?v=10&encoding=json"
# GUILDS (1) | GUILD_MESSAGES (512) | MESSAGE_CONTENT (32768)
DISCORD_INTENTS = 1 | 512 | 32768
DISCORD_MAX_INCOMING_CHARS = 1500
DISCORD_MAX_REPLY_CHARS = 2000
DISCORD_JOB_TTL_SEC = 180.0
DISCORD_MAX_PENDING_JOBS = 64

_CONTROL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+")
_FATAL_CLOSE_CODES: Dict[int, str] = {
    4004: "DISCORD_BOT_TOKEN không hợp lệ hoặc đã bị thu hồi (close 4004).",
    4010: "Shard configuration không hợp lệ (close 4010).",
    4011: "Bot yêu cầu sharding (close 4011).",
    4012: "Phiên bản Discord Gateway không hợp lệ (close 4012).",
    4013: "Discord Gateway intents không hợp lệ (close 4013).",
    4014: "Chưa bật MESSAGE CONTENT INTENT trong Discord Developer Portal -> Bot (close 4014).",
}


def sanitize_discord_message(raw_text: str, bot_user_id: Optional[str] = None) -> str:
    """Strips bot mentions, control chars, collapses extra horizontal whitespace, and caps length."""
    text = raw_text or ""
    if bot_user_id:
        text = re.sub(rf"<@!?{re.escape(bot_user_id)}>", "", text)
    text = _CONTROL_RE.sub(" ", text)
    text = re.sub(r"[^\S\n]+", " ", text).strip()
    if len(text) > DISCORD_MAX_INCOMING_CHARS:
        text = text[:DISCORD_MAX_INCOMING_CHARS].rstrip() + "..."
    return text


def extract_author_name(payload: Dict[str, Any]) -> str:
    """Extracts display nickname / global_name / username from a MESSAGE_CREATE payload."""
    member = payload.get("member") or {}
    author = payload.get("author") or {}
    raw = (
        (member.get("nick") if isinstance(member, dict) else None)
        or (author.get("global_name") if isinstance(author, dict) else None)
        or (author.get("username") if isinstance(author, dict) else None)
        or "Discord User"
    )
    clean = _CONTROL_RE.sub(" ", str(raw)).strip()
    return (clean or "Discord User")[:48]


def chunk_discord_text(text: str, limit: int = DISCORD_MAX_REPLY_CHARS) -> List[str]:
    """Splits a reply into Discord-safe chunks (<= 2000 chars) on natural boundaries."""
    clean = (text or "").strip()
    if not clean:
        return []
    if len(clean) <= limit:
        return [clean]
    chunks: List[str] = []
    remaining = clean
    while remaining:
        if len(remaining) <= limit:
            chunks.append(remaining)
            break
        split_at = remaining.rfind("\n", 0, limit + 1)
        if split_at < limit // 2:
            split_at = remaining.rfind(" ", 0, limit + 1)
        if split_at < limit // 3:
            split_at = limit
        piece = remaining[:split_at].strip()
        if piece:
            chunks.append(piece)
        remaining = remaining[split_at:].strip()
    return chunks


class DiscordBridge:
    """Manages a background Discord Gateway v10 session and browser SSE relay."""

    def __init__(self) -> None:
        self._task: Optional[asyncio.Task[None]] = None
        self._stop_event: Optional[asyncio.Event] = None
        self._http: Optional[httpx.AsyncClient] = None
        self._subscribers: List[asyncio.Queue[Dict[str, Any]]] = []
        self._pending_jobs: Dict[str, Dict[str, Any]] = {}
        self._fallback_tasks: set[asyncio.Task[Any]] = set()

        self._connected: bool = False
        self._bot_user_id: Optional[str] = None
        self._bot_username: Optional[str] = None
        self._last_error: Optional[str] = None
        self._session_id: Optional[str] = None
        self._resume_url: Optional[str] = None
        self._seq: Optional[int] = None

    @property
    def is_configured(self) -> bool:
        return bool(get_discord_bot_token() and get_discord_channel_id())

    def status_snapshot(self) -> Dict[str, Any]:
        return {
            "configured": self.is_configured,
            "connected": self._connected,
            "botUser": self._bot_username,
            "channelId": get_discord_channel_id() or None,
            "replyInChat": is_discord_reply_in_chat_enabled(),
            "webClients": len(self._subscribers),
            "pendingJobs": len(self._pending_jobs),
            "lastError": self._last_error,
        }

    def start(self) -> None:
        if (os.environ.get("AMADEUS_DISCORD_ENABLED") or "").strip().lower() in ("0", "false", "no", "off"):
            return
        if "unittest" in sys.modules:
            return
        if not self.is_configured:
            logger.info("[Amadeus Discord] Bridge inactive (DISCORD_BOT_TOKEN or DISCORD_CHANNEL_ID not set).")
            return
        if self._task is not None and not self._task.done():
            return
        self._stop_event = asyncio.Event()
        self._last_error = None
        self._task = asyncio.create_task(self._gateway_loop(), name="amadeus-discord-bridge")

    async def stop(self) -> None:
        if self._stop_event is not None:
            self._stop_event.set()
        if self._task is not None and not self._task.done():
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
        self._task = None
        for task in list(self._fallback_tasks):
            if not task.done():
                task.cancel()
        self._fallback_tasks.clear()
        self._connected = False
        if self._http is not None and not self._http.is_closed:
            await self._http.aclose()
        self._http = None

    def _get_http(self) -> httpx.AsyncClient:
        if self._http is None or self._http.is_closed:
            self._http = httpx.AsyncClient(timeout=15.0)
        return self._http

    def _auth_headers(self) -> Dict[str, str]:
        return {
            "Authorization": f"Bot {get_discord_bot_token()}",
            "Content-Type": "application/json",
            "User-Agent": "OpenAmadeus (https://github.com/lucca3447/OpenAmadeus, 0.5.0)",
        }

    def _sweep_stale_jobs(self) -> None:
        now = time.time()
        expired = [jid for jid, job in self._pending_jobs.items() if now - job["createdAt"] > DISCORD_JOB_TTL_SEC]
        for jid in expired:
            self._pending_jobs.pop(jid, None)
        while len(self._pending_jobs) > DISCORD_MAX_PENDING_JOBS:
            oldest_key = next(iter(self._pending_jobs))
            self._pending_jobs.pop(oldest_key, None)

    def subscribe(self) -> asyncio.Queue[Dict[str, Any]]:
        q: asyncio.Queue[Dict[str, Any]] = asyncio.Queue(maxsize=32)
        self._subscribers.append(q)
        return q

    def unsubscribe(self, q: asyncio.Queue[Dict[str, Any]]) -> None:
        try:
            self._subscribers.remove(q)
        except ValueError:
            pass

    async def sse_event_stream(self) -> AsyncIterator[str]:
        q = self.subscribe()
        try:
            init_payload = {"event": "status", "status": self.status_snapshot()}
            yield f"event: status\ndata: {json.dumps(init_payload, ensure_ascii=False)}\n\n"
            while True:
                try:
                    ev = await asyncio.wait_for(q.get(), timeout=20.0)
                    name = ev.get("event", "message")
                    yield f"event: {name}\ndata: {json.dumps(ev, ensure_ascii=False)}\n\n"
                except asyncio.TimeoutError:
                    yield ": keepalive\n\n"
        except asyncio.CancelledError:
            raise
        finally:
            self.unsubscribe(q)

    def _broadcast_status(self) -> None:
        ev = {"event": "status", "status": self.status_snapshot()}
        for q in list(self._subscribers):
            if q.full():
                try:
                    q.get_nowait()
                except asyncio.QueueEmpty:
                    pass
            try:
                q.put_nowait(ev)
            except asyncio.QueueFull:
                pass

    async def trigger_typing(self, channel_id: str) -> None:
        if not get_discord_bot_token():
            return
        try:
            await self._get_http().post(
                f"{DISCORD_API_BASE}/channels/{channel_id}/typing",
                headers=self._auth_headers(),
            )
        except Exception as exc:
            logger.debug("[Amadeus Discord] Typing indicator skipped: %s", exc)

    async def send_channel_message(
        self,
        channel_id: str,
        text: str,
        reply_to_message_id: Optional[str] = None,
    ) -> bool:
        token = get_discord_bot_token()
        if not token or not channel_id:
            return False
        chunks = chunk_discord_text(text)
        if not chunks:
            return False

        client = self._get_http()
        ok = True
        for idx, chunk in enumerate(chunks):
            body: Dict[str, Any] = {
                "content": chunk,
                # Prevent user-injected @everyone/@here/role pings via model output.
                "allowed_mentions": {"parse": [], "replied_user": False},
            }
            if idx == 0 and reply_to_message_id:
                body["message_reference"] = {
                    "message_id": reply_to_message_id,
                    "channel_id": channel_id,
                    "fail_if_not_exists": False,
                }
            try:
                res = await client.post(
                    f"{DISCORD_API_BASE}/channels/{channel_id}/messages",
                    headers=self._auth_headers(),
                    json=body,
                )
                if res.status_code not in (200, 201):
                    logger.warning(
                        "[Amadeus Discord] Reply failed (%s): %s",
                        res.status_code,
                        res.text[:240],
                    )
                    ok = False
                    break
            except Exception as exc:
                logger.warning("[Amadeus Discord] Reply transport error: %s", exc)
                ok = False
                break
        return ok

    def handle_message_create(self, data: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        target_channel = get_discord_channel_id()
        channel_id = str(data.get("channel_id") or "")
        if not target_channel or channel_id != target_channel:
            return None

        author = data.get("author") or {}
        if not isinstance(author, dict):
            return None
        if author.get("bot"):
            return None
        author_id = str(author.get("id") or "")
        if self._bot_user_id and author_id == self._bot_user_id:
            return None

        content = sanitize_discord_message(str(data.get("content") or ""), self._bot_user_id)
        if not content:
            return None

        author_name = extract_author_name(data)
        job: Dict[str, Any] = {
            "jobId": uuid.uuid4().hex[:12],
            "channelId": channel_id,
            "messageId": str(data.get("id") or ""),
            "author": author_name,
            "content": content,
            "prompt": f"[Discord - {author_name}]: {content}",
            "createdAt": time.time(),
        }

        self._sweep_stale_jobs()

        # Always show typing indicator in Discord when a message is accepted.
        try:
            loop = asyncio.get_running_loop()
            typing_task = loop.create_task(self.trigger_typing(channel_id))
            self._fallback_tasks.add(typing_task)
            typing_task.add_done_callback(self._fallback_tasks.discard)
        except RuntimeError:
            pass

        if self._subscribers:
            self._pending_jobs[job["jobId"]] = job
            # Route to the most recently attached web UI tab so multiple open tabs don't double-answer.
            target_q = self._subscribers[-1]
            if target_q.full():
                try:
                    target_q.get_nowait()
                except asyncio.QueueEmpty:
                    pass
            target_q.put_nowait({"event": "discord_message", "job": job})
        else:
            try:
                loop = asyncio.get_running_loop()
                fb_task = loop.create_task(self._fallback_backend_reply(job))
                self._fallback_tasks.add(fb_task)
                fb_task.add_done_callback(self._fallback_tasks.discard)
            except RuntimeError:
                pass
        return job

    async def _fallback_backend_reply(self, job: Dict[str, Any]) -> None:
        if not is_discord_reply_in_chat_enabled():
            return
        try:
            from app.schemas.chat import ChatRequest
            from app.services.llm.orchestrator import orchestrator

            req = ChatRequest(
                message=job["prompt"],
                sessionId=f"discord_{job['channelId']}",
                lang="vi",
                canonicalVoice=False,
                allowModelFallback=True,
                allowOfflineSimulatorFallback=False,
            )
            res = await orchestrator.handle_chat(req)
            if not res.error and res.response and res.response.strip():
                await self.send_channel_message(
                    job["channelId"],
                    res.response.strip(),
                    reply_to_message_id=job.get("messageId"),
                )
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.warning("[Amadeus Discord] Fallback reply error: %s", exc)

    async def submit_web_reply(
        self,
        job_id: str,
        reply: str,
        error: Optional[str] = None,
    ) -> Dict[str, Any]:
        self._sweep_stale_jobs()
        job = self._pending_jobs.pop((job_id or "").strip(), None)
        if not job:
            return {"ok": False, "sent": False, "detail": "Unknown or already completed jobId."}
        if error or not is_discord_reply_in_chat_enabled():
            return {"ok": True, "sent": False}
        clean_reply = (reply or "").strip()
        if not clean_reply:
            return {"ok": True, "sent": False}
        sent = await self.send_channel_message(
            job["channelId"],
            clean_reply,
            reply_to_message_id=job.get("messageId"),
        )
        return {"ok": True, "sent": sent}

    async def _gateway_loop(self) -> None:
        assert self._stop_event is not None
        backoff = 2.0
        while not self._stop_event.is_set():
            token = get_discord_bot_token()
            if not token or not get_discord_channel_id():
                self._connected = False
                self._broadcast_status()
                return

            gateway_url = self._resume_url or DISCORD_GATEWAY_URL
            if "v=10" not in gateway_url:
                sep = "&" if "?" in gateway_url else "?"
                gateway_url = f"{gateway_url}{sep}v=10&encoding=json"

            heartbeat_task: Optional[asyncio.Task[None]] = None
            try:
                async with websockets.connect(
                    gateway_url,
                    max_size=4 * 1024 * 1024,
                    ping_interval=None,
                ) as ws:
                    heartbeat_ack = True

                    async def _heartbeat_loop(interval_sec: float) -> None:
                        nonlocal heartbeat_ack
                        # Discord requires an initial jittered wait before the first heartbeat.
                        await asyncio.sleep(interval_sec * random.uniform(0.15, 0.85))
                        while not self._stop_event.is_set():
                            if not heartbeat_ack:
                                logger.warning("[Amadeus Discord] Missed heartbeat ACK; reconnecting...")
                                await ws.close(code=4000)
                                return
                            heartbeat_ack = False
                            await ws.send(json.dumps({"op": 1, "d": self._seq}))
                            await asyncio.sleep(interval_sec)

                    async for raw_frame in ws:
                        if self._stop_event.is_set():
                            break
                        payload = json.loads(raw_frame)
                        op = payload.get("op")
                        seq = payload.get("s")
                        if seq is not None:
                            self._seq = int(seq)

                        if op == 10:
                            interval_ms = int((payload.get("d") or {}).get("heartbeat_interval", 41250))
                            if heartbeat_task is not None and not heartbeat_task.done():
                                heartbeat_task.cancel()
                            heartbeat_task = asyncio.create_task(_heartbeat_loop(max(5.0, interval_ms / 1000.0)))

                            if self._session_id and self._seq is not None:
                                await ws.send(
                                    json.dumps(
                                        {
                                            "op": 6,
                                            "d": {
                                                "token": token,
                                                "session_id": self._session_id,
                                                "seq": self._seq,
                                            },
                                        }
                                    )
                                )
                            else:
                                await ws.send(
                                    json.dumps(
                                        {
                                            "op": 2,
                                            "d": {
                                                "token": token,
                                                "intents": DISCORD_INTENTS,
                                                "properties": {
                                                    "os": "windows",
                                                    "browser": "openamadeus",
                                                    "device": "openamadeus",
                                                },
                                            },
                                        }
                                    )
                                )
                        elif op == 1:
                            await ws.send(json.dumps({"op": 1, "d": self._seq}))
                        elif op == 11:
                            heartbeat_ack = True
                        elif op == 7:
                            logger.info("[Amadeus Discord] Gateway requested reconnect.")
                            await ws.close(code=4000)
                            break
                        elif op == 9:
                            resumable = bool(payload.get("d"))
                            if not resumable:
                                self._session_id = None
                                self._resume_url = None
                                self._seq = None
                            logger.warning("[Amadeus Discord] Invalid session (resumable=%s); reconnecting.", resumable)
                            await ws.close(code=4000)
                            break
                        elif op == 0:
                            event_type = payload.get("t")
                            event_data = payload.get("d") or {}
                            if event_type == "READY":
                                user = event_data.get("user") or {}
                                self._bot_user_id = str(user.get("id") or "") or None
                                self._bot_username = str(user.get("username") or "AmadeusBot")
                                self._session_id = event_data.get("session_id")
                                self._resume_url = event_data.get("resume_gateway_url")
                                self._connected = True
                                self._last_error = None
                                backoff = 2.0
                                logger.info(
                                    "[Amadeus Discord] Connected as '%s' watching channel %s.",
                                    self._bot_username,
                                    get_discord_channel_id(),
                                )
                                print(
                                    f"[Amadeus Discord] Connected as '{self._bot_username}' watching channel {get_discord_channel_id()}."
                                )
                                self._broadcast_status()
                            elif event_type == "RESUMED":
                                self._connected = True
                                self._last_error = None
                                backoff = 2.0
                                self._broadcast_status()
                            elif event_type == "MESSAGE_CREATE":
                                self.handle_message_create(event_data)
            except asyncio.CancelledError:
                raise
            except ConnectionClosed as exc:
                self._connected = False
                rcvd = getattr(exc, "rcvd", None)
                code = rcvd.code if rcvd is not None else getattr(exc, "code", None)
                if code in _FATAL_CLOSE_CODES:
                    self._last_error = _FATAL_CLOSE_CODES[code]
                    logger.error("[Amadeus Discord] %s", self._last_error)
                    print(f"[Amadeus Discord] {self._last_error}")
                    self._broadcast_status()
                    return
                self._last_error = f"Discord Gateway disconnected (code {code}); reconnecting..."
                logger.warning("[Amadeus Discord] %s", self._last_error)
                self._broadcast_status()
            except Exception as exc:
                self._connected = False
                self._last_error = f"Discord Gateway error: {type(exc).__name__}"
                logger.warning("[Amadeus Discord] Gateway exception: %s", exc)
                self._broadcast_status()
            finally:
                if heartbeat_task is not None and not heartbeat_task.done():
                    heartbeat_task.cancel()
                    try:
                        await heartbeat_task
                    except asyncio.CancelledError:
                        pass

            if self._stop_event.is_set():
                break
            try:
                await asyncio.wait_for(self._stop_event.wait(), timeout=backoff)
            except asyncio.TimeoutError:
                pass
            backoff = min(backoff * 2.0, 30.0)


discord_bridge = DiscordBridge()
