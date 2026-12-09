import base64
import os
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from fastapi.testclient import TestClient

SERVER_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(SERVER_DIR))

from main import app
from app.services.discord_bridge import (
    DISCORD_MAX_IMAGE_RAW_BYTES,
    DiscordBridge,
    _build_discord_proxy_webp_url,
    chunk_discord_text,
    detect_image_mime,
    discord_bridge,
    extract_author_name,
    extract_discord_image_candidates,
    sanitize_discord_message,
)


_SAMPLE_PNG = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01"
_SAMPLE_JPEG = b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01"
_SAMPLE_WEBP = b"RIFF\x18\x00\x00\x00WEBPVP8 \x0c\x00\x00\x00"


class _FakeStreamResponse:
    def __init__(self, chunks, status_code=200, headers=None):
        self._chunks = chunks
        self.status_code = status_code
        self.headers = headers or {}

    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, tb):
        return False

    async def aiter_bytes(self, chunk_size=65536):
        for chunk in self._chunks:
            yield chunk


class TestDiscordBridge(unittest.IsolatedAsyncioTestCase):
    def test_sanitize_and_author_and_chunking(self):
        self.assertEqual(
            sanitize_discord_message("<@123456>  xin\x00 chào   Kurisu! ", bot_user_id="123456"),
            "xin chào Kurisu!",
        )
        self.assertEqual(sanitize_discord_message("<@!123456>   ", bot_user_id="123456"), "")

        author = extract_author_name(
            {
                "member": {"nick": "Okabe Rintaro"},
                "author": {"global_name": "Hououin", "username": "okabe"},
            }
        )
        self.assertEqual(author, "Okabe Rintaro")

        chunks = chunk_discord_text(("Từ khóa thử nghiệm. " * 220).strip(), limit=2000)
        self.assertGreaterEqual(len(chunks), 2)
        self.assertTrue(all(len(c) <= 2000 for c in chunks))

    async def test_message_routing_to_web_and_reply(self):
        bridge = DiscordBridge()
        bridge._bot_user_id = "999"
        q = bridge.subscribe()

        with patch.dict(
            os.environ,
            {
                "DISCORD_BOT_TOKEN": "fake_bot_token_for_unit_test",
                "DISCORD_CHANNEL_ID": "967389697183744013",
                "DISCORD_REPLY_IN_CHAT": "true",
            },
            clear=False,
        ), patch.object(bridge, "trigger_typing", new_callable=AsyncMock):
            # Ignore unrelated channel and bot messages
            self.assertIsNone(
                bridge.handle_message_create(
                    {"id": "1", "channel_id": "111", "content": "hi", "author": {"id": "2", "bot": False}}
                )
            )
            self.assertIsNone(
                bridge.handle_message_create(
                    {"id": "2", "channel_id": "967389697183744013", "content": "bot", "author": {"id": "999", "bot": True}}
                )
            )

            job = bridge.handle_message_create(
                {
                    "id": "555",
                    "channel_id": "967389697183744013",
                    "content": "<@999> Chào Kurisu!",
                    "author": {"id": "42", "username": "huy", "global_name": "Huy"},
                }
            )
            self.assertIsNotNone(job)
            assert job is not None
            self.assertEqual(job["prompt"], "[Discord - Huy]: Chào Kurisu!")

            ev = q.get_nowait()
            self.assertEqual(ev["event"], "discord_message")
            self.assertEqual(ev["job"]["jobId"], job["jobId"])

            with patch.object(bridge, "send_channel_message", new_callable=AsyncMock, return_value=True) as mock_send:
                res = await bridge.submit_web_reply(job["jobId"], "Chào cậu, có việc gì thế?")
                self.assertEqual(res, {"ok": True, "sent": True})
                mock_send.assert_awaited_once_with(
                    "967389697183744013",
                    "Chào cậu, có việc gì thế?",
                    reply_to_message_id="555",
                )

                # Duplicate submission must fail cleanly
                dup = await bridge.submit_web_reply(job["jobId"], "Lặp lại")
                self.assertFalse(dup["ok"])

    async def test_fallback_backend_reply_when_no_web_client(self):
        bridge = DiscordBridge()
        job = {
            "jobId": "job123",
            "channelId": "967389697183744013",
            "messageId": "777",
            "author": "LabMem",
            "content": "Thử offline tab",
            "prompt": "[Discord - LabMem]: Thử offline tab",
        }
        with patch.dict(
            os.environ,
            {
                "DISCORD_BOT_TOKEN": "fake_bot_token_for_unit_test",
                "DISCORD_CHANNEL_ID": "967389697183744013",
                "DISCORD_REPLY_IN_CHAT": "true",
            },
            clear=False,
        ), patch(
            "app.services.llm.orchestrator.orchestrator.handle_chat",
            new_callable=AsyncMock,
            return_value=SimpleNamespace(error=None, response="Tôi vẫn đang trực tuyến đây."),
        ), patch.object(bridge, "send_channel_message", new_callable=AsyncMock, return_value=True) as mock_send:
            await bridge._fallback_backend_reply(job)
            mock_send.assert_awaited_once_with(
                "967389697183744013",
                "Tôi vẫn đang trực tuyến đây.",
                reply_to_message_id="777",
            )

    def test_status_and_reply_endpoints_never_expose_token(self):
        fake_secret = "MFAKE_TOKEN_SECRET_SHOULD_NEVER_LEAK"
        with patch.dict(
            os.environ,
            {"DISCORD_BOT_TOKEN": fake_secret, "DISCORD_CHANNEL_ID": "967389697183744013"},
            clear=False,
        ):
            client = TestClient(app)
            st = client.get("/api/discord/status")
            self.assertEqual(st.status_code, 200)
            self.assertNotIn(fake_secret, st.text)
            data = st.json()
            self.assertTrue(data["configured"])
            self.assertEqual(data["channelId"], "967389697183744013")

            with patch.object(discord_bridge, "submit_web_reply", new_callable=AsyncMock, return_value={"ok": True, "sent": True}):
                rep = client.post("/api/discord/reply", json={"jobId": "abc", "reply": "Ok"})
                self.assertEqual(rep.status_code, 200)
                self.assertEqual(rep.json(), {"ok": True, "sent": True})

    def test_detect_image_mime_and_candidate_extraction(self):
        self.assertEqual(detect_image_mime(_SAMPLE_PNG), "image/png")
        self.assertEqual(detect_image_mime(_SAMPLE_JPEG), "image/jpeg")
        self.assertEqual(detect_image_mime(_SAMPLE_WEBP), "image/webp")
        self.assertIsNone(detect_image_mime(b"<html>not an image</html>"))
        self.assertIsNone(detect_image_mime(b"GIF89a\x01\x00\x01\x00\x00\x00"))

        payload = {
            "attachments": [
                {"filename": "clip.mp4", "content_type": "video/mp4", "url": "https://cdn.discordapp.com/a.mp4"},
                {"filename": "anim.gif", "content_type": "image/gif", "url": "https://cdn.discordapp.com/a.gif"},
                {"filename": "1.png", "content_type": "image/png", "url": "https://cdn.discordapp.com/1.png", "size": 100},
                {"filename": "2.JPG", "url": "https://cdn.discordapp.com/2.JPG", "size": 200},
                {"filename": "3.webp", "content_type": "image/webp; charset=utf-8", "url": "https://cdn.discordapp.com/3.webp"},
                {"filename": "4.png", "content_type": "image/png", "url": "https://cdn.discordapp.com/4.png"},
                {"filename": "5.png", "content_type": "image/png", "url": "https://cdn.discordapp.com/5.png"},
            ]
        }
        cands = extract_discord_image_candidates(payload)
        self.assertEqual(len(cands), 4)
        self.assertEqual([c["label"] for c in cands], ["1.png", "2.JPG", "3.webp", "4.png"])

        resized = _build_discord_proxy_webp_url(
            "https://media.discordapp.net/attachments/1/2/big.png?ex=abc&is=def&hm=123"
        )
        self.assertIsNotNone(resized)
        assert resized is not None
        self.assertIn("ex=abc", resized)
        self.assertIn("hm=123", resized)
        self.assertIn("format=webp", resized)
        self.assertIn("width=1280", resized)
        self.assertIsNone(_build_discord_proxy_webp_url("https://evil.example/a.png"))

    async def test_fetch_discord_images_ssrf_and_size_guards(self):
        bridge = DiscordBridge()
        requested_urls = []

        class _FakeHttp:
            def stream(self, method, url, **kwargs):
                requested_urls.append(url)
                if "oversized.png" in url:
                    return _FakeStreamResponse([b"\x89PNG\r\n\x1a\n" + b"0" * (DISCORD_MAX_IMAGE_RAW_BYTES + 10)])
                if "format=webp" in url:
                    return _FakeStreamResponse([_SAMPLE_WEBP])
                return _FakeStreamResponse([_SAMPLE_PNG])

        with patch.object(bridge, "_get_http", return_value=_FakeHttp()):
            # Non-Discord / loopback URLs must be blocked before any HTTP request is made.
            blocked = await bridge.fetch_discord_images(
                {
                    "attachments": [
                        {"filename": "local.png", "content_type": "image/png", "url": "http://127.0.0.1:8000/secret.png"},
                        {"filename": "evil.png", "content_type": "image/png", "url": "https://evil.example/evil.png"},
                    ]
                }
            )
            self.assertEqual(blocked, [])
            self.assertEqual(requested_urls, [])

            # Oversized stream without proxy_url is rejected; oversized attachment WITH media.discordapp.net proxy uses resized WebP.
            fetched = await bridge.fetch_discord_images(
                {
                    "attachments": [
                        {
                            "filename": "oversized.png",
                            "content_type": "image/png",
                            "url": "https://cdn.discordapp.com/attachments/1/2/oversized.png",
                            "size": 1024,
                        },
                        {
                            "filename": "big_screen.png",
                            "content_type": "image/png",
                            "url": "https://cdn.discordapp.com/attachments/1/2/big_screen.png",
                            "proxy_url": "https://media.discordapp.net/attachments/1/2/big_screen.png?ex=1&is=2&hm=3",
                            "size": DISCORD_MAX_IMAGE_RAW_BYTES + 500000,
                        },
                        {
                            "filename": "cat.png",
                            "content_type": "image/png",
                            "url": "https://cdn.discordapp.com/attachments/1/2/cat.png",
                            "size": len(_SAMPLE_PNG),
                        },
                    ]
                }
            )
            self.assertEqual(len(fetched), 2)
            self.assertEqual(fetched[0]["mimeType"], "image/webp")
            self.assertEqual(fetched[0]["label"], "big_screen.png")
            self.assertEqual(base64.b64decode(fetched[0]["data"]), _SAMPLE_WEBP)
            self.assertEqual(fetched[1]["mimeType"], "image/png")
            self.assertEqual(fetched[1]["label"], "cat.png")
            self.assertEqual(base64.b64decode(fetched[1]["data"]), _SAMPLE_PNG)

    async def test_image_only_message_routes_to_web_and_fallback(self):
        bridge = DiscordBridge()
        bridge._bot_user_id = "999"
        q = bridge.subscribe()
        sample_b64 = base64.b64encode(_SAMPLE_PNG).decode("ascii")

        with patch.dict(
            os.environ,
            {
                "DISCORD_BOT_TOKEN": "fake_bot_token_for_unit_test",
                "DISCORD_CHANNEL_ID": "967389697183744013",
                "DISCORD_REPLY_IN_CHAT": "true",
            },
            clear=False,
        ), patch.object(bridge, "trigger_typing", new_callable=AsyncMock), patch.object(
            bridge,
            "fetch_discord_images",
            new_callable=AsyncMock,
            return_value=[{"mimeType": "image/png", "data": sample_b64, "source": "file", "label": "meme.png"}],
        ):
            job = await bridge._process_message_create(
                {
                    "id": "888",
                    "channel_id": "967389697183744013",
                    "content": "",
                    "author": {"id": "42", "username": "thinh", "global_name": "Thịnh"},
                    "attachments": [
                        {"filename": "meme.png", "content_type": "image/png", "url": "https://cdn.discordapp.com/attachments/1/2/meme.png"}
                    ],
                }
            )
            self.assertIsNotNone(job)
            assert job is not None
            self.assertIn("[Discord - Thịnh]:", job["prompt"])
            self.assertEqual(len(job["images"]), 1)
            self.assertNotIn("images", bridge._pending_jobs[job["jobId"]])

            ev = q.get_nowait()
            self.assertEqual(ev["event"], "discord_message")
            self.assertEqual(len(ev["job"]["images"]), 1)

            captured_reqs = []

            async def _fake_handle_chat(req):
                captured_reqs.append(req)
                return SimpleNamespace(error=None, response="Ồ, ảnh này thú vị đấy.")

            with patch(
                "app.services.llm.orchestrator.orchestrator.handle_chat",
                side_effect=_fake_handle_chat,
            ), patch.object(bridge, "send_channel_message", new_callable=AsyncMock, return_value=True) as mock_send:
                await bridge._fallback_backend_reply(job)
                self.assertEqual(len(captured_reqs), 1)
                self.assertEqual(len(captured_reqs[0].images), 1)
                self.assertEqual(captured_reqs[0].images[0].mimeType, "image/png")
                mock_send.assert_awaited_once_with(
                    "967389697183744013",
                    "Ồ, ảnh này thú vị đấy.",
                    reply_to_message_id="888",
                )


if __name__ == "__main__":
    unittest.main()
