import os
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from fb_marketplace import ChatDetail, ChatMessage, ChatSummary, MessageSender
from keytake import KeytakeBot, ReplyRules, load_local_settings


class FakeSession:
    def __init__(self, chat):
        self.chat = chat
        self.sent = []

    async def list_chats(self):
        return [self.chat.summary]

    async def get_chat(self, chat_id, *, recent):
        return self.chat

    async def send_confirmed_reply(self, chat_id, listing_id, incoming_id, text):
        self.sent.append((chat_id, listing_id, incoming_id, text))
        return ChatMessage(MessageSender.SELLER, text, message_id=f"sent-{len(self.sent)}")


def make_chat(listing_id, messages, title=None):
    url = f"https://www.facebook.com/marketplace/item/{listing_id}"
    summary = ChatSummary("777", "https://www.facebook.com/messages/t/777", True, MessageSender.BUYER)
    return ChatDetail(summary=summary, listing_url=url, listing_name=title, messages=messages)


class KeytakeTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        defaults = Path(__file__).resolve().parents[1] / "keytake" / "reply-rules.json"
        self.rules = ReplyRules.load(defaults)
        self.rules.listings.update({
            "123": {"available": True, "inheritDefaultReplies": True},
            "456": {"available": True, "inheritDefaultReplies": True,
                    "templates": {"availability": {"en": "Still available, collect in Sentul."}}},
        })
        self.events = []

    async def notify(self, kind, event=None):
        self.events.append((kind, event))

    def test_local_env_loads_phone_and_preserves_process_overrides(self):
        with TemporaryDirectory() as folder, patch.dict(os.environ, {"OPENWA_SESSION_ID": "service"}, clear=True):
            path = Path(folder) / ".env"
            path.write_text(
                "OPENWA_OPERATOR_PHONE=+12025550123\nOPENWA_SESSION_ID=file\nUNRELATED=ignored\n",
                encoding="utf-8",
            )
            load_local_settings(path)
            self.assertEqual(os.environ["OPENWA_OPERATOR_PHONE"], "+12025550123")
            self.assertEqual(os.environ["OPENWA_SESSION_ID"], "service")
            self.assertNotIn("UNRELATED", os.environ)

    def test_one_question_can_select_different_listing_replies(self):
        messages = [ChatMessage(MessageSender.BUYER, "Hi, is this available?", "in-1")]
        first = self.rules.choose("123", messages, None, None)
        second = self.rules.choose("456", messages, None, None)
        self.assertIn("Kepong", first.text)
        self.assertEqual(second.text, "Still available, collect in Sentul.")
        self.assertIsNone(self.rules.choose("999", messages, None, None))

    async def test_kl_then_fuzzy_location_in_same_language_and_deduplicated(self):
        first = ChatMessage(MessageSender.BUYER, "Hai, adakah ini tersedia?", "in-1")
        messages = [first]
        session = FakeSession(make_chat("123", messages))
        bot = KeytakeBot(self.rules, ":memory:", notify=self.notify, live=True,
                         classify=lambda *_: {"intent": "locationFollowUp", "location": "Batu Caves"})
        self.addCleanup(bot.close)
        await bot.run_once(session)
        messages.extend([
            ChatMessage(MessageSender.SELLER, session.sent[-1][3], "sent-1"),
            ChatMessage(MessageSender.BUYER, " kl ", "in-2"),
        ])
        await bot.run_once(session)
        self.assertEqual(session.sent[-1][3], "mne area kl ya?")
        messages.extend([
            ChatMessage(MessageSender.SELLER, session.sent[-1][3], "sent-2"),
            ChatMessage(MessageSender.BUYER, "sy kat area batu caves je", "in-3"),
        ])
        await bot.run_once(session)
        await bot.run_once(session)
        self.assertEqual(len(session.sent), 3)
        self.assertEqual(session.sent[-1][3], "Blh jmpa hari ni? Apa masa kamu ok?")
        self.assertEqual(sum(kind == "record" for kind, _ in self.events), 3)

    async def test_unknown_listing_notifies_with_link_and_preview_never_sends(self):
        incoming = ChatMessage(MessageSender.BUYER, "Hi, is this available?", "in-1")
        session = FakeSession(make_chat("999", [incoming]))
        preview = KeytakeBot(self.rules, ":memory:", notify=self.notify, live=False)
        self.addCleanup(preview.close)
        await preview.run_once(session)
        self.assertEqual(self.events, [])
        bot = KeytakeBot(self.rules, ":memory:", notify=self.notify, live=True)
        self.addCleanup(bot.close)
        await bot.run_once(session)
        self.assertEqual(session.sent, [])
        handoffs = [event for kind, event in self.events if kind == "manual"]
        self.assertEqual(len(handoffs), 1)
        self.assertEqual(handoffs[0]["threadUrl"], session.chat.summary.chat_url)

    async def test_uncertain_send_goes_to_human_without_retry(self):
        incoming = ChatMessage(MessageSender.BUYER, "Hi, is this available?", "in-1")
        session = FakeSession(make_chat("123", [incoming]))

        async def ambiguous(*args):
            session.sent.append(args)
            raise RuntimeError("sender did not confirm")

        session.send_confirmed_reply = ambiguous
        bot = KeytakeBot(self.rules, ":memory:", notify=self.notify, live=True)
        self.addCleanup(bot.close)
        await bot.run_once(session)
        await bot.run_once(session)
        self.assertEqual(len(session.sent), 1)
        self.assertEqual([kind for kind, _ in self.events].count("manual"), 1)
        self.assertNotIn("record", [kind for kind, _ in self.events])

    async def test_rental_titles_use_the_rental_templates_and_exact_duration(self):
        for language, first, duration, expected_first, expected_second in [
            ("ms", "Hai, adakah ini tersedia?", "SEHARI", "Bila kamu mahu sewa", "blh bg tarikh?"),
            ("en", "Hi, is this available?", "one day", "What is your rental period?",
             "please provide rental date, thanks"),
            ("en", "Hi, is this available?", "sehari", "What is your rental period?", "blh bg tarikh?"),
        ]:
            with self.subTest(language=language):
                messages = [ChatMessage(MessageSender.BUYER, first, "in-1")]
                session = FakeSession(make_chat("999", messages, "(sewa / rental) Camera"))
                bot = KeytakeBot(self.rules, ":memory:", notify=self.notify, live=True)
                self.addCleanup(bot.close)
                await bot.run_once(session)
                self.assertEqual(session.sent[-1][3], expected_first)
                messages.extend([
                    ChatMessage(MessageSender.SELLER, expected_first, "sent-1"),
                    ChatMessage(MessageSender.BUYER, duration, "in-2"),
                ])
                await bot.run_once(session)
                self.assertEqual(session.sent[-1][3], expected_second)

    async def test_rental_duration_with_another_question_goes_to_human(self):
        messages = [ChatMessage(MessageSender.BUYER, "Hi, is this available?", "in-1")]
        session = FakeSession(make_chat("999", messages, "(SEWA / Rental) Camera"))
        bot = KeytakeBot(self.rules, ":memory:", notify=self.notify, live=True)
        self.addCleanup(bot.close)
        await bot.run_once(session)
        messages.extend([
            ChatMessage(MessageSender.SELLER, session.sent[-1][3], "sent-1"),
            ChatMessage(MessageSender.BUYER, "one day, how much?", "in-2"),
        ])
        await bot.run_once(session)
        self.assertEqual(len(session.sent), 1)
        self.assertEqual([kind for kind, _ in self.events].count("manual"), 1)
