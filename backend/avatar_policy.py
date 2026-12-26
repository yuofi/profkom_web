"""Pure legacy-avatar classification shared by migration and directory reads."""

from urllib.parse import urlsplit


def is_vk_photo(url):
    host = (urlsplit(url or "").hostname or "").lower()
    return any(
        host == h or host.endswith("." + h)
        for h in (
            "vk.com",
            "vk.ru",
            "vkuserphoto.ru",
            "userapi.com",
            "vk-cdn.net",
            "vkuser.net",
        )
    )
