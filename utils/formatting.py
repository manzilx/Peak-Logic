"""Display and formatting helpers."""

from datetime import date, timedelta
from typing import Optional


def format_duration(days: int) -> str:
    """Format duration in working days to human-readable string."""
    if days == 0:
        return "0d (Milestone)"
    if days == 1:
        return "1 day"
    weeks = days // 5
    remaining = days % 5
    if weeks == 0:
        return f"{days} days"
    if remaining == 0:
        return f"{weeks}w"
    return f"{weeks}w {remaining}d"


def format_float(total_float: Optional[int]) -> str:
    """Format float value with indicator."""
    if total_float is None:
        return "N/A"
    if total_float < 0:
        return f"{total_float}d (DELAYED)"
    if total_float == 0:
        return "0d (CRITICAL)"
    return f"{total_float}d"


def float_color(total_float: Optional[int]) -> str:
    """Return color string based on float value."""
    if total_float is None:
        return "gray"
    if total_float <= 0:
        return "#ef4444"
    if total_float <= 5:
        return "#E67E22"
    return "#27AE60"


def status_icon(status: str) -> str:
    """Return status indicator character."""
    icons = {
        "Not Started": "○",
        "In Progress": "◐",
        "Complete": "●",
    }
    return icons.get(status, "○")


def dependency_label(dep_type: str, lag: int) -> str:
    """Format a dependency as a human-readable label (e.g., 'FS+2d')."""
    label = dep_type
    if lag > 0:
        label += f"+{lag}d"
    elif lag < 0:
        label += f"{lag}d"
    return label


def percent_bar(value: float, width: int = 20) -> str:
    """Create a text-based progress bar."""
    filled = int(value / 100 * width)
    return f"[{'█' * filled}{'░' * (width - filled)}] {value:.0f}%"
