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
    DiscordBridge,
    chunk_discord_text,
    discord_bridge,
    extract_author_name,
    sanitize_discord_message,
)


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


if __name__ == "__main__":
    unittest.main()
