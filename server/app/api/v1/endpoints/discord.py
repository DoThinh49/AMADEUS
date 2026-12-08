"""FastAPI endpoints for the Discord Live Chat Bridge."""

from typing import Optional
from fastapi import APIRouter
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from app.services.discord_bridge import discord_bridge

router = APIRouter(prefix="/discord")


class DiscordReplyRequest(BaseModel):
    jobId: str = Field(..., min_length=1, max_length=64)
    reply: str = Field(default="", max_length=12000)
    error: Optional[str] = Field(default=None, max_length=1000)


@router.get("/status")
async def get_discord_status():
    return discord_bridge.status_snapshot()


@router.get("/events")
async def stream_discord_events():
    return StreamingResponse(
        discord_bridge.sse_event_stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@router.post("/reply")
async def post_discord_reply(req: DiscordReplyRequest):
    return await discord_bridge.submit_web_reply(req.jobId, req.reply, req.error)
