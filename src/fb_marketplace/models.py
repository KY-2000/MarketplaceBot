from __future__ import annotations

from dataclasses import asdict, dataclass, field
from datetime import datetime
from enum import StrEnum
from typing import Any

class MessageSender(StrEnum):
    BUYER = "buyer"
    SELLER = "seller"
    UNKNOWN = "unknown"


@dataclass(slots=True)
class SessionConfig:
    user_data_dir: str
    headless: bool = True
    browser_channel: str | None = None
    slow_mo_ms: int = 0
    timeout_ms: int = 15_000
    scroll_pause_ms: int = 750
    facebook_email: str | None = None
    facebook_password: str | None = None
    manual_login: bool = False
    pause_on_auth_failure: bool = False
    manual_login_check_interval_ms: int = 2_000
    facebook_home_url: str = "https://www.facebook.com/"
    facebook_login_url: str = "https://www.facebook.com/login"
    marketplace_inbox_url: str = "https://www.facebook.com/marketplace/inbox?targetTab=SELLER"


@dataclass(slots=True)
class ChatSummary:
    chat_id: str
    chat_url: str
    unread: bool
    latest_message_sender: MessageSender
    latest_message_preview: str | None = None
    latest_message_label: str | None = None
    latest_message_at: datetime | None = None
    latest_message_age_seconds: int | None = None
    buyer_name: str | None = None
    listing_name: str | None = None
    listing_url: str | None = None
    raw_text_parts: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        from .helpers import extract_listing_id

        return {
            "buyer_name": self.buyer_name,
            "chat_id": self.chat_id,
            "chat_url": self.chat_url,
            "latest_message": {
                "sender": self.latest_message_sender,
                "sent_at": self.latest_message_at.isoformat() if self.latest_message_at else None,
                "read_by_me": not self.unread,
                "preview": self.latest_message_preview,
            },
            "listing": {
                "id": extract_listing_id(self.listing_url),
                "url": self.listing_url,
                "name": self.listing_name,
            },
        }


@dataclass(slots=True)
class ChatMessage:
    sender: MessageSender
    text: str
    message_id: str | None = None
    timestamp_label: str | None = None
    sent_at: datetime | None = None
    age_seconds: int | None = None
    message_url: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "sender": self.sender,
            "sent_at": self.sent_at.isoformat() if self.sent_at else None,
            "text": self.text,
        }


@dataclass(slots=True)
class ListingDetail:
    url: str
    title: str | None = None
    description: str | None = None
    price: str | None = None
    condition: str | None = None
    seller_name: str | None = None
    location_city: str | None = None
    location_state: str | None = None

    def to_dict(self) -> dict[str, Any]:
        from .helpers import extract_listing_id

        return {
            "id": extract_listing_id(self.url),
            "url": self.url,
            "title": self.title,
            "description": self.description,
            "price": self.price,
            "condition": self.condition,
            "seller_name": self.seller_name,
            "location": {
                "city": self.location_city,
                "state": self.location_state,
            },
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> ListingDetail:
        location = data.get("location") or {}
        url = data.get("url")
        if not url and data.get("id"):
            url = f"https://www.facebook.com/marketplace/item/{data['id']}"
        if not url:
            raise ValueError("listing dict must include url or id")

        return cls(
            url=url,
            title=data.get("title"),
            description=data.get("description"),
            price=data.get("price"),
            condition=data.get("condition"),
            seller_name=data.get("seller_name"),
            location_city=location.get("city"),
            location_state=location.get("state"),
        )


@dataclass(slots=True)
class ChatDetail:
    summary: ChatSummary
    buyer_name: str | None = None
    listing_name: str | None = None
    listing_url: str | None = None
    messages: list[ChatMessage] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        from .helpers import extract_listing_id

        return {
            "chat_id": self.summary.chat_id,
            "chat_url": self.summary.chat_url,
            "buyer_name": self.buyer_name,
            "listing": {
                "id": extract_listing_id(self.listing_url),
                "name": self.listing_name,
                "url": self.listing_url,
            },
            "messages": [message.to_dict() for message in self.messages],
        }
