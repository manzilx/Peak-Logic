"""Interactive Plotly Gantt chart with Primavera-style visualization.

Uses Plotly shapes for bars (fast rendering with 1000+ activities)
and a scatter trace for hover interactivity.  Grid columns (ID, Name,
Start, Finish, Dur, %, TF) are rendered as Plotly annotations inside
the left margin so they scroll in perfect lockstep with bars.
"""

from datetime import date, timedelta
from typing import Dict, List, Optional

import plotly.graph_objects as go
import pandas as pd

from config import (
    COLOR_CRITICAL, COLOR_NON_CRITICAL, COLOR_COMPLETE,
    COLOR_MILESTONE, COLOR_BASELINE, COLOR_TODAY_LINE,
)

# Milliseconds per day (Plotly date axis unit)
MS_PER_DAY = 86_400_000

# ── Grid column layout (xshift px from left edge of plot area) ──────────
# Each tuple: (xshift, xanchor, header_label, font_color, font_family, font_size)
_GRID_COLS = [
    (-708, "left",  "ID",     "#71717a", "Inter, -apple-system, sans-serif",       10.5),
    (-548, "left",  "NAME",   "#18181b", "Inter, -apple-system, sans-serif",       10.5),
    (-260, "left",  "START",  "#71717a", "SF Mono, Menlo, Consolas, monospace",    9.5),
    (-168, "left",  "FINISH", "#71717a", "SF Mono, Menlo, Consolas, monospace",    9.5),
    (-68,  "right", "DUR",    "#3f3f46", "Inter, -apple-system, sans-serif",       10.0),
    (-42,  "right", "%",      "#3f3f46", "Inter, -apple-system, sans-serif",       10.0),
    (-12,  "right", "TF",     "#a1a1aa", "SF Mono, Menlo, Consolas, monospace",    9.5),
]

_GRID_LEFT_MARGIN = 720


def create_gantt_chart(
    activities: List[dict],
    baselines: Optional[List[dict]] = None,
    show_dependencies: bool = True,
    show_today: bool = True,
    title: str = "",
    height_per_row: int = 32,
    min_height: int = 500,
    show_labels: bool = True,
    grid_data: Optional[List[dict]] = None,
) -> go.Figure:
    """Create an interactive Gantt chart styled like Primavera P6.

    Uses shapes for bars (performant) with a scatter overlay for hover.
    When *grid_data* is provided, the left margin becomes an embedded
    data grid rendered entirely with Plotly annotations — guaranteeing
    pixel-perfect vertical alignment with bars at every scroll position.
    """
    if not activities:
        fig = go.Figure()
        fig.update_layout(
            title="No activities to display",
            plot_bgcolor="#fafafa",
            paper_bgcolor="#fafafa",
        )
        return fig

    # Build y-axis labels and mapping  (preserve caller sort order)
    act_names = []
    y_map: Dict[int, int] = {}
    for i, act in enumerate(activities):
        label = f"{act['code']}  {act['name']}"
        if len(label) > 50:
            label = label[:47] + "..."
        act_names.append(label)
        y_map[act["id"]] = i

    n = len(activities)
    fig = go.Figure()

    all_starts: list = []
    all_finishes: list = []
    shapes: list = []
    hover_x: list = []
    hover_y: list = []
    hover_text: list = []
    milestone_x: list = []
    milestone_y: list = []
    milestone_text: list = []
    milestone_colors: list = []

    # ── Baseline bars ───────────────────────────────────────────────────
    if baselines:
        bl_map = {b["activity_id"]: b for b in baselines}
        for act in activities:
            bl = bl_map.get(act["id"])
            if bl and bl.get("planned_start") and bl.get("planned_finish"):
                y_idx = y_map[act["id"]]
                shapes.append(dict(
                    type="rect",
                    x0=bl["planned_start"].isoformat(),
                    x1=bl["planned_finish"].isoformat(),
                    y0=y_idx - 0.36,
                    y1=y_idx + 0.36,
                    fillcolor="rgba(148,163,184,0.25)",
                    line=dict(width=0.5, color="rgba(148,163,184,0.15)"),
                    layer="below",
                ))

    # ── Main activity bars ──────────────────────────────────────────────
    for act in activities:
        y_idx = y_map[act["id"]]
        start = act.get("early_start") or act.get("planned_start")
        finish = act.get("early_finish") or act.get("planned_finish")
        if not start or not finish:
            continue

        all_starts.append(start)
        all_finishes.append(finish)

        # Color
        if act.get("status") == "Complete":
            bar_color = "#10B981"
        elif act.get("is_critical"):
            bar_color = "#EF4444"
        else:
            bar_color = "#3B82F6"

        is_milestone = (start == finish) or act.get("duration", 1) == 0
        pct = act.get("percent_complete", 0) or 0
        tf = act.get("total_float")
        tf_str = f"{tf}d" if tf is not None else "N/A"
        dur = act.get("duration", 0) or 0

        hover_label = (
            f"<b>{act['code']}</b> — {act['name']}<br>"
            f"Start: {start}  |  Finish: {finish}<br>"
            f"Duration: {dur}d  |  Float: {tf_str}<br>"
            f"Progress: {pct:.0f}%  |  {act.get('status', '')}"
        )

        if is_milestone:
            milestone_x.append(start.isoformat())
            milestone_y.append(y_idx)
            milestone_text.append(hover_label)
            milestone_colors.append("#EF4444" if act.get("is_critical") else "#6366F1")
        else:
            if finish <= start:
                finish = start + timedelta(days=1)

            shapes.append(dict(
                type="rect",
                x0=start.isoformat(), x1=finish.isoformat(),
                y0=y_idx - 0.30, y1=y_idx + 0.30,
                fillcolor=bar_color, opacity=0.82,
                line=dict(width=0.5, color="rgba(0,0,0,0.08)"),
            ))

            if pct > 0:
                prog_days = max(1, int((finish - start).days * pct / 100))
                prog_end = start + timedelta(days=prog_days)
                shapes.append(dict(
                    type="rect",
                    x0=start.isoformat(), x1=prog_end.isoformat(),
                    y0=y_idx - 0.18, y1=y_idx + 0.18,
                    fillcolor=bar_color, opacity=1.0,
                    line=dict(width=0),
                ))

            mid_date = start + (finish - start) / 2
            hover_x.append(mid_date.isoformat())
            hover_y.append(y_idx)
            hover_text.append(hover_label)

    # ── Hover scatter ───────────────────────────────────────────────────
    if hover_x:
        fig.add_trace(go.Scatter(
            x=hover_x, y=hover_y, mode="markers",
            marker=dict(size=1, opacity=0),
            hovertemplate="%{customdata}<extra></extra>",
            customdata=hover_text, showlegend=False,
        ))

    # ── Milestones ──────────────────────────────────────────────────────
    if milestone_x:
        fig.add_trace(go.Scatter(
            x=milestone_x, y=milestone_y, mode="markers",
            marker=dict(symbol="diamond", size=9, color=milestone_colors,
                        line=dict(width=1, color="rgba(0,0,0,0.2)")),
            hovertemplate="%{customdata}<extra></extra>",
            customdata=milestone_text, showlegend=False,
        ))

    # ── Today line ──────────────────────────────────────────────────────
    if show_today and all_starts:
        today_str = date.today().isoformat()
        shapes.append(dict(
            type="line", x0=today_str, x1=today_str,
            y0=-0.5, y1=n - 0.5,
            line=dict(color="#ef4444", width=2, dash="dot"),
        ))
        fig.add_annotation(
            x=today_str, y=-0.8, text="Today", showarrow=False,
            font=dict(size=9, color="#ef4444", family="Inter, sans-serif"),
        )

    # ── Date axis range ─────────────────────────────────────────────────
    if all_starts and all_finishes:
        min_date = min(all_starts) - timedelta(days=14)
        max_date = max(all_finishes) + timedelta(days=14)
    else:
        min_date = date.today() - timedelta(days=30)
        max_date = date.today() + timedelta(days=180)

    # ── Embedded grid (annotations in left margin) ──────────────────────
    use_grid = grid_data is not None and len(grid_data) > 0

    if use_grid:
        left_margin = _GRID_LEFT_MARGIN
        y_tickvals = list(range(n))
        y_ticktext = [""] * n
        y_tickfont = dict(size=1, color="rgba(0,0,0,0)")

        # Column headers — pinned in top margin via yref="paper"
        for xshift, xanchor, label, _, _, _ in _GRID_COLS:
            fig.add_annotation(
                x=0, xref="paper", xshift=xshift,
                y=1, yref="paper", yshift=8,
                text=f"<b>{label}</b>",
                showarrow=False, xanchor=xanchor,
                font=dict(size=9.5, color="#a1a1aa",
                          family="Inter, -apple-system, sans-serif"),
            )

        # Vertical separator between grid and chart area
        shapes.append(dict(
            type="line",
            x0=0, x1=0, xref="paper",
            y0=-0.5, y1=n - 0.5, yref="y",
            line=dict(color="#e4e4e7", width=1),
        ))

        # Row separators (horizontal) spanning into left margin
        for i in range(n + 1):
            shapes.append(dict(
                type="line",
                x0=-0.82, x1=1, xref="paper",
                y0=i - 0.5, y1=i - 0.5, yref="y",
                line=dict(color="rgba(226,232,240,0.35)", width=0.5),
            ))

        # Data annotations — one per cell
        for i, gd in enumerate(grid_data):
            is_crit = gd.get("is_critical", False)
            is_mile = gd.get("dur") == 0

            # Row accent — thin colored line on left edge
            accent_color = "#EF4444" if is_crit else "#6366F1" if is_mile else "#3B82F6"
            shapes.append(dict(
                type="line",
                x0=-0.82, x1=-0.82, xref="paper",
                y0=i - 0.45, y1=i + 0.45, yref="y",
                line=dict(color=accent_color, width=2.5),
            ))

            # Alternating row background
            if i % 2 == 0:
                shapes.append(dict(
                    type="rect",
                    x0=-0.82, x1=0, xref="paper",
                    y0=i - 0.5, y1=i + 0.5, yref="y",
                    fillcolor="rgba(248,250,252,0.6)",
                    line=dict(width=0), layer="below",
                ))

            row_vals = [
                gd.get("code", ""),
                (gd.get("name", "") or "")[:44],
                str(gd.get("start", ""))[:10],
                str(gd.get("finish", ""))[:10],
                str(gd.get("dur", "")),
                str(gd.get("pct", "")),
                str(gd.get("tf", "")),
            ]
            for j, (xshift, xanchor, _, fcolor, ffamily, fsize) in enumerate(_GRID_COLS):
                # Name column: bolder + darker
                if j == 1:
                    fweight = 600
                    fc = "#18181b"
                else:
                    fweight = 400
                    fc = fcolor

                fig.add_annotation(
                    x=0, xref="paper", xshift=xshift,
                    y=i, yref="y",
                    text=row_vals[j],
                    showarrow=False, xanchor=xanchor,
                    font=dict(size=fsize, color=fc, family=ffamily),
                )

    elif show_labels:
        left_margin = 360
        y_tickvals = list(range(n))
        y_ticktext = act_names
        y_tickfont = dict(size=10, color="#3f3f46", family="Inter, -apple-system, sans-serif")
    else:
        left_margin = 10
        y_tickvals = list(range(n))
        y_ticktext = [""] * n
        y_tickfont = dict(size=1, color="rgba(0,0,0,0)")

    # ── Layout ──────────────────────────────────────────────────────────
    chart_height = max(min_height, n * height_per_row + 40)

    title_config = {}
    if title:
        title_config["title"] = dict(
            text=title,
            font=dict(size=13, color="#18181b", family="Inter, sans-serif"),
            x=0, y=0.99,
        )

    fig.update_layout(
        **title_config,
        shapes=shapes,
        height=chart_height,
        xaxis=dict(
            type="date",
            range=[min_date.isoformat(), max_date.isoformat()],
            showgrid=True,
            gridcolor="rgba(226,232,240,0.5)",
            gridwidth=1,
            dtick="M1",
            tickformat="%b '%y",
            tickfont=dict(size=10, color="#a1a1aa",
                          family="Inter, -apple-system, sans-serif"),
            side="top",
            showline=True, linecolor="#e4e4e7", linewidth=1,
            zeroline=False,
        ),
        yaxis=dict(
            tickvals=y_tickvals,
            ticktext=y_ticktext,
            autorange="reversed",
            showgrid=True,
            gridcolor="rgba(226,232,240,0.25)",
            dtick=1,
            tickfont=y_tickfont,
            showline=True, linecolor="#e4e4e7",
            range=[-0.5, n - 0.5],
        ),
        showlegend=False,
        margin=dict(l=left_margin, r=30, t=28, b=10),
        plot_bgcolor="#FFFFFF",
        paper_bgcolor="#fafafa",
        hoverlabel=dict(
            bgcolor="#18181b", font_size=11,
            font_family="Inter, -apple-system, sans-serif",
            font_color="#F1F5F9",
            bordercolor="rgba(59,130,246,0.3)",
        ),
        dragmode="pan",
    )

    return fig


def create_resource_histogram(
    resource_data: List[dict],
    capacity: float = 1.0,
    title: str = "Resource Loading",
) -> go.Figure:
    """Stacked resource loading histogram."""
    if not resource_data:
        fig = go.Figure()
        fig.update_layout(title="No resource data", plot_bgcolor="#fafafa")
        return fig

    df = pd.DataFrame(resource_data)
    resources = df["resource_name"].unique()

    fig = go.Figure()
    colors = ["#3B82F6", "#10B981", "#F59E0B", "#EF4444", "#8B5CF6", "#06B6D4"]
    for i, resource in enumerate(resources):
        rdf = df[df["resource_name"] == resource]
        fig.add_trace(go.Bar(
            x=rdf["date"], y=rdf["units"],
            name=resource, marker_color=colors[i % len(colors)],
        ))

    fig.add_hline(
        y=capacity,
        line=dict(color="#EF4444", width=2, dash="dash"),
        annotation_text="Max Capacity",
        annotation_font=dict(size=10, color="#EF4444"),
    )

    fig.update_layout(
        title=dict(text=title, font=dict(size=13, color="#18181b")),
        barmode="stack",
        xaxis=dict(type="date", title="", tickfont=dict(size=10)),
        yaxis=dict(title="Units", tickfont=dict(size=10)),
        height=350,
        plot_bgcolor="#FFFFFF",
        paper_bgcolor="#fafafa",
        margin=dict(l=50, r=16, t=40, b=30),
    )
    return fig


def create_s_curve(
    dates: List[date],
    planned: List[float],
    actual: List[float],
    title: str = "S-Curve: Planned vs Actual",
) -> go.Figure:
    """Planned vs actual progress S-curve."""
    fig = go.Figure()

    fig.add_trace(go.Scatter(
        x=dates, y=planned, mode="lines", name="Planned",
        line=dict(color="#3B82F6", width=2, dash="dash"),
        fill="tozeroy", fillcolor="rgba(59,130,246,0.05)",
    ))
    fig.add_trace(go.Scatter(
        x=dates, y=actual, mode="lines+markers", name="Actual",
        line=dict(color="#EF4444", width=2), marker=dict(size=4),
    ))

    fig.update_layout(
        title=dict(text=title, font=dict(size=13, color="#18181b")),
        xaxis=dict(title="", type="date", tickfont=dict(size=10)),
        yaxis=dict(title="Progress (%)", range=[0, 105], tickfont=dict(size=10)),
        height=350,
        plot_bgcolor="#FFFFFF",
        paper_bgcolor="#fafafa",
        margin=dict(l=50, r=16, t=40, b=30),
        legend=dict(orientation="h", y=1.08),
    )
    return fig
