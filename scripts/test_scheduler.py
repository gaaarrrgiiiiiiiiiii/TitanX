import argparse
import concurrent.futures
import json
import time
import urllib.error
import urllib.request


def request(root, path, method="GET", headers=None):
    query = urllib.request.Request(root + path, method=method, headers=headers or {})
    try:
        response = urllib.request.urlopen(query, timeout=5)
    except urllib.error.HTTPError as error:
        response = error
    with response:
        return response.code, response.headers, response.read()


def snapshot(root):
    code, _, body = request(root, "/api/load/snapshot")
    assert code == 200, (code, body)
    return json.loads(body)


def wait_until(check, label, seconds=100):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        result = check()
        if result:
            return result
        time.sleep(.12)
    raise AssertionError("Timed out waiting for " + label)


def main(root, offline, workers_offline):
    code, headers, body = request(root, "/")
    assert code == 200 and b"Job <span>flow" in body
    assert headers["X-Content-Type-Options"] == "nosniff"
    assert "frame-ancestors 'none'" in headers["Content-Security-Policy"]
    assert request(root, "/", "HEAD")[2] == b""
    assert request(root, "/missing")[0] == 404
    assert request(root, "/lucide.svg")[1]["Content-Type"] == "image/svg+xml"
    assert json.loads(request(root, "/health")[2])["mode"] == "cpp-scheduler"
    if offline:
        assert request(root, "/api/load/snapshot")[0] == 503
        print("C++ dashboard and offline Redis contract passed.")
        return

    if workers_offline:
        wait_until(lambda: not snapshot(root)["workersOnline"], "worker heartbeat to expire", 12)
        last_run = snapshot(root)["run"]
        code, _, body = request(root, "/api/load/scenario?preset=normal", "POST")
        assert code == 503 and b"Workers are offline" in body
        assert snapshot(root)["run"] == last_run
        print("Redis remained reachable and the API refused a new preset without workers.")
        return

    wait_until(lambda: snapshot(root)["workersOnline"], "all workers online", 15)
    assert request(root, "/api/load/scenario?preset=missing", "POST")[0] == 400
    assert request(root, "/api/load/command?source=missing", "POST")[0] == 400
    assert request(root, "/api/load/scenario?preset=normal")[0] == 405
    assert request(root, "/api/load/scenario?preset=single", "POST", {"Origin": "https://example.com"})[0] == 403

    def settled(preset, total):
        run = snapshot(root)["run"]
        if run and run["name"] == preset and not run["running"]:
            assert run["completed"] == total and run["failed"] == 0 and run["open"] == 0
            return run
        return None

    def start(preset):
        return request(root, "/api/load/scenario?preset=" + preset, "POST")[0]

    with concurrent.futures.ThreadPoolExecutor(2) as executor:
        assert sorted(executor.map(start, ["normal", "normal"])) == [202, 409]
    normal = wait_until(lambda: settled("normal", 12), "normal workload")
    assert normal["deferred"] == 0
    assert any(event["status"] == "retry" for event in normal["events"])
    assert start("burst") == 202
    observed = {"peak": 0, "deferred": 0, "workers": set(), "parallel": False, "rejected": False}
    pickups = {}

    def burst_finished():
        state = snapshot(root)
        run = state["run"]
        assert run["name"] == "burst" and run["id"] != normal["id"]
        assert run["open"] <= 48 and run["failed"] == 0
        assert run["pending"] + run["accepted"] == run["sent"]
        observed["peak"] = max(observed["peak"], run["open"])
        observed["deferred"] = max(observed["deferred"], run["pending"])
        active = [job["worker"] for job in run["active"]]
        assert len(active) == len(set(active)) and len(active) <= 4
        observed["workers"].update(active)
        observed["parallel"] |= len(active) == 4
        for event in run["events"]:
            assert event["runId"] == run["id"]
            if event["status"] == "running":
                pickups.setdefault(event["worker"], set()).add(event["id"])
        if run["open"] == 48 and not observed["rejected"]:
            status, headers, _ = request(root, "/api/load/command?source=storefront", "POST")
            assert status in (202, 429)
            if status == 429:
                assert headers["Retry-After"] == "2"
                observed["rejected"] = True
        if not run["running"]:
            assert run["completed"] == 160 and run["pending"] == 0
            return run
        return None

    burst = wait_until(burst_finished, "flash-sale workload")
    assert observed["peak"] == 48 and observed["deferred"] > 0 and observed["parallel"] and observed["rejected"]
    assert len(observed["workers"]) == 4 and all(len(jobs) > 1 for jobs in pickups.values())
    assert burst["p95"] > normal["p95"] and burst["history"][-1]["open"] == 0
    assert start("single") == 202
    single = wait_until(lambda: settled("single", 1), "single command")
    assert single["id"] != burst["id"]
    assert single["p95"] < burst["p95"]
    print(f"C++ Redis tests passed. Normal p95 {normal['p95']} ms. Flash sale p95 {burst['p95']} ms. "
          f"{burst['deferred']} deferred. All 160 completed across four workers.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("root")
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--offline", action="store_true")
    modes.add_argument("--workers-offline", action="store_true")
    args = parser.parse_args()
    main(args.root, args.offline, args.workers_offline)
