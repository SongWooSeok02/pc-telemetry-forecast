"""Write a fully synthetic, non-identifying demo dataset for the S3-04/S2-07b tools.

Nothing here is measured. The machine id is "demo-pc", timestamps start on a fixed
2030 date, and the temperature curve is a made-up first-order response to a scripted
load pattern. Output is deterministic (fixed seed) so reports can be reproduced.
"""
from __future__ import annotations

import argparse
import csv
import json
import random
from datetime import datetime, timedelta, timezone
from pathlib import Path

START = datetime(2030, 1, 1, tzinfo=timezone.utc)
DAYS = 8
MACHINE = "demo-pc"
BOOT, CONFIG = "demo-boot-1", "demo-sensors-1"
# Scripted session: idle 20 min -> CPU load 15 min -> cooldown 25 min, once per hour.
CYCLE = 3600
STAGES = (("idle", 0, 1200), ("cpu_load", 1200, 2100), ("cpu_cooldown", 2100, CYCLE))


def stage_at(second: int) -> str:
    offset = second % CYCLE
    return next(name for name, begin, end in STAGES if begin <= offset < end)


def workload(second: int) -> str:
    offset = second % CYCLE
    if 1200 <= offset < 1320 or 2100 <= offset < 2220:
        return "transition"
    return "high_load" if stage_at(second) == "cpu_load" else "idle"


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--seed", type=int, default=20301)
    args = parser.parse_args()
    args.output_dir.mkdir(parents=True, exist_ok=True)
    rng = random.Random(args.seed)
    temperature = 40.0
    model_rows, baseline_rows = [], []
    for second in range(DAYS * 86400):
        stamp = (START + timedelta(seconds=second)).strftime("%Y-%m-%dT%H:%M:%SZ")
        load = stage_at(second) == "cpu_load"
        target = 75.0 if load else 40.0
        temperature += (target - temperature) / 90.0 + rng.gauss(0, 0.05)
        reading = round(temperature + rng.gauss(0, 0.2), 2)
        missing = second % 43200 < 60  # scripted 60 s sensor dropout every 12 h
        kind = workload(second)
        model_rows.append((MACHINE, "cpu", stamp, "" if missing else reading,
                           "missing" if missing else "ok", "ok", kind, BOOT, CONFIG,
                           round(85.0 if load else 12.0, 1), "ok"))
        baseline_rows.append((MACHINE, "cpu/package/temp", stamp, "" if missing else reading,
                              "missing" if missing else "ok", kind))
    with (args.output_dir / "demo-telemetry.csv").open("w", newline="", encoding="utf-8") as handle:
        writer = csv.writer(handle)
        writer.writerow(("machine_id", "target", "observed_at", "temperature", "temperature_quality",
                         "time_quality", "workload", "boot_session_id", "sensor_config_id",
                         "power", "power_quality"))
        writer.writerows(model_rows)
    with (args.output_dir / "demo-baseline.csv").open("w", newline="", encoding="utf-8") as handle:
        writer = csv.writer(handle)
        writer.writerow(("machine_id", "sensor_id", "observed_at", "value", "quality", "workload"))
        writer.writerows(baseline_rows)
    sessions = []
    for hour in range(DAYS * 24):
        began = START + timedelta(hours=hour)
        events = [{"transition_id": f"demo-{hour}-{i}", "target": "cpu", "validation": "valid",
                   "transition_status": "observed", "from_stage": a, "to_stage": b,
                   "transition_at_utc": (began + timedelta(seconds=at)).isoformat()}
                  for i, (a, b, at) in enumerate((("idle", "cpu_load", 1200), ("cpu_load", "cpu_cooldown", 2100)), 1)]
        sessions.append({"machine_id": MACHINE, "session_id": f"demo-{hour}", "status": "completed",
                         "run_started_at_utc": began.isoformat(),
                         "run_ended_at_utc": (began + timedelta(seconds=CYCLE)).isoformat(),
                         "boot_session_id": BOOT, "sensor_config_id": CONFIG, "transitions": events})
    (args.output_dir / "demo-labels.json").write_text(json.dumps(sessions, indent=1), encoding="utf-8")


if __name__ == "__main__":
    main()
