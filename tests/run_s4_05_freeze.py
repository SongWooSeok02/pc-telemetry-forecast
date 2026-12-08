"""Re-run the S4-05 freeze from scratch on synthetic data (no real PC data).

Usage: python tests/run_s4_05_freeze.py <empty-output-dir>
Writes synthetic.csv, model.json, evaluation.json, freeze.json and prints hashes as JSON.
The schedule is a synthetic 2030 window; no agreed real dates exist yet.
"""
import csv
import hashlib
import json
import math
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

START = datetime(2026, 11, 1, tzinfo=timezone.utc)
DAYS = 8
FREEZE_DEADLINE = "2030-02-10T09:00+09:00"
REPORT_DEADLINE = "2030-02-12T09:00+09:00"


def sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main() -> None:
    out = Path(sys.argv[1])
    out.mkdir(parents=True, exist_ok=False)
    data = out / "synthetic.csv"
    with data.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.writer(handle)
        writer.writerow(["machine_id", "target", "observed_at", "temperature", "temperature_quality",
                         "time_quality", "workload", "boot_session_id", "sensor_config_id"])
        for i in range(DAYS * 86_400):
            value = round(50 + 10 * math.sin(i / 900), 3)
            writer.writerow(["synthetic-pc", "cpu", (START + timedelta(seconds=i)).isoformat().replace("+00:00", "Z"),
                             value, "ok", "ok", "idle", "boot", "config"])
    run = [sys.executable, "-m"]
    subprocess.run(run + ["ml.temperature_model", "train", "--input", str(data), "--machine-id", "synthetic-pc",
                          "--target", "cpu", "--output-dir", str(out)], check=True)
    report = json.loads((out / "evaluation.json").read_text(encoding="utf-8"))
    reviewed = (START + timedelta(days=DAYS + 1)).isoformat()
    subprocess.run(run + ["ml.final_evaluation", "freeze", "--model", str(out / "model.json"),
                          "--development-report", str(out / "evaluation.json"), "--reviewed-through", reviewed,
                          "--freeze-deadline", FREEZE_DEADLINE, "--report-deadline", REPORT_DEADLINE,
                          "--output", str(out / "freeze.json")], check=True)
    freeze = json.loads((out / "freeze.json").read_text(encoding="utf-8"))
    print(json.dumps({
        "input_sha256": sha(data), "model_sha256": sha(out / "model.json"),
        "development_report_sha256": sha(out / "evaluation.json"),
        "freeze_manifest_sha256": sha(out / "freeze.json"),
        "frozen_at": freeze["frozen_at"], "reviewed_through": freeze["reviewed_through"],
        "source_sha256": freeze["source_sha256"], "policy": freeze["policy"],
        "selected_model": json.loads((out / "model.json").read_text(encoding="utf-8"))["selected_model"],
        "development_decision": report.get("decision"),
    }, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
