"""Shared validators retain the owning models' field rules and normalization."""

import pytest
from pydantic import ValidationError

from avatar_policy import is_vk_photo
from bot_console import CommandIn
from broadcasts import BroadcastIn
from main import ChangePasswordIn, CommentCreateIn, RegisterIn, TaskCreateIn
from test_v13_access_contract import REGISTER


@pytest.mark.parametrize("model,payload", [
    (TaskCreateIn, {"title": "Task"}),
    (CommentCreateIn, {"content": "Comment"}),
    (BroadcastIn, {"text": "Broadcast"}),
    (CommandIn, {"kind": "restart"}),
])
def test_optional_request_key_validation(model, payload):
    canonical = "a0b1c2d3-e4f5-4678-9012-abcdefabcdef"
    assert model.model_validate(payload).idempotency_key is None
    assert model.model_validate({**payload, "idempotency_key": None}).idempotency_key is None
    for value in (canonical, canonical.upper(), canonical.replace("-", "")):
        assert model.model_validate({**payload, "idempotency_key": value}).idempotency_key == canonical
    for value in ("", "not-a-uuid", " " + canonical + " ", 42):
        # Broadcast text/key fields retain their existing whitespace stripping.
        if model is BroadcastIn and isinstance(value, str) and value.strip() == canonical:
            assert model.model_validate({**payload, "idempotency_key": value}).idempotency_key == canonical
            continue
        with pytest.raises(ValidationError) as error:
            model.model_validate({**payload, "idempotency_key": value})
        assert error.value.errors()[0]["loc"] == ("idempotency_key",)


@pytest.mark.parametrize("model,field,payload", [
    (RegisterIn, "password", REGISTER),
    (ChangePasswordIn, "new_password", {}),
])
def test_password_limits_and_existing_whitespace_rules(model, field, payload):
    for value in ("", "   ", "x" * 4097):
        with pytest.raises(ValidationError) as error:
            model.model_validate({**payload, field: value})
        assert error.value.errors()[0]["loc"] == (field,)
    assert model.model_validate({**payload, field: "x" * 4096}).model_dump()[field] == "x" * 4096
    value = model.model_validate({**payload, field: " padded "}).model_dump()[field]
    assert value == ("padded" if model is RegisterIn else " padded ")


@pytest.mark.parametrize("host", ["vk.com", "vk.ru", "vkuserphoto.ru", "userapi.com", "vk-cdn.net", "vkuser.net"])
def test_legacy_vk_photo_hosts_and_subdomains(host):
    assert is_vk_photo("https://" + host.upper() + "/photo.jpg")
    assert is_vk_photo("https://cdn." + host + "/photo.jpg")
    assert not is_vk_photo("https://" + host + ".example.org/photo.jpg")
    assert not is_vk_photo("https://not" + host + "/photo.jpg")


@pytest.mark.parametrize("value", [None, "", "/avatars/leaf.svg", "https://example.org/photo.jpg"])
def test_other_avatar_urls_are_preserved(value):
    assert not is_vk_photo(value)
