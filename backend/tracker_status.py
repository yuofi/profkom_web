"""Public tracker vocabulary; private assignment outcomes keep their own states."""

BACKLOG = "backlog"
STATUSES = ("open", "in_progress", "completed", "closed", "cancelled")
TERMINAL_STATUSES = {"closed", "cancelled"}
BACKLOG_STATUSES = {"open", *TERMINAL_STATUSES}
LABELS = {"open": "Открыта", "in_progress": "В работе", "completed": "Выполнена", "closed": "Закрыта", "cancelled": "Отменена"}
ALIASES = {
    "assigned": "open", "help_required": "in_progress", "needs_revision": "in_progress",
    "submitted": "completed", "accepted": "closed", "not_completed": "closed",
}


def public_status(value):
    return ALIASES.get(value, value) if value else "open"


def assignment_status_as_public(value):
    """Private exclusion from accounting never cancels the shared task."""
    return "closed" if value == "cancelled" else public_status(value)
