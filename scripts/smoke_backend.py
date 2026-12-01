"""Exercise the TitanX API against an isolated development database."""

import argparse
import json
import os
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen


def call(base, path, *, method="GET", body=None, token=None, status=200):
    headers = {"Content-Type": "application/json"} if body is not None else {}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    data = json.dumps(body).encode() if body is not None else None
    request = Request(base + path, data=data, headers=headers, method=method)
    try:
        response = urlopen(request, timeout=10)
    except HTTPError as error:
        response = error
    with response:
        assert response.status == status, (method, path, response.status, status)
        text = response.read().decode()
        if response.headers.get_content_type() == "application/json":
            return json.loads(text)
        return text


def exercise(base):
    def login(account, key):
        return call(base, "/api/v1/auth/login", method="POST",
                    body={"accountId": account, "password": os.environ[key]})["accessToken"]

    def submit(token, side, price, quantity, order_type="LIMIT"):
        return call(base, "/api/v1/orders", method="POST", token=token, body={
            "symbol": "AAPL", "side": side, "type": order_type, "price": price, "quantity": quantity,
        })

    assert call(base, "/api/v1/health")["ready"]
    maker = login("trader", "TITANX_TRADER_KEY")
    taker = login("trader2", "TITANX_SECOND_TRADER_KEY")
    assert call(base, "/api/v1/admin/halt", method="POST", status=401)["error"] == "UNAUTHORIZED"
    assert call(base, "/api/v1/admin/halt", method="POST", token=maker, status=403)["error"] == "FORBIDDEN"
    ask = submit(maker, "SELL", "150.00000001", 50)
    assert ask["status"] == "PENDING"
    order_path = f"/api/v1/orders/{ask['orderId']}?symbol=AAPL"
    assert call(base, order_path, method="DELETE", token=taker, status=404)["error"] == "ORDER_NOT_FOUND"
    buy = submit(taker, "BUY", "0", 25, "MARKET")
    assert buy["status"] == "FILLED"
    assert len(buy["trades"]) == 1
    assert buy["trades"][0]["price"] == "150.00000001"
    assert buy["trades"][0]["quantity"] == 25
    book = call(base, "/api/v1/orderbook/AAPL")
    assert book["asks"][0]["totalQuantity"] == 25
    metrics = call(base, "/metrics")
    assert "titanx_orders_checked_total 2" in metrics
    assert "titanx_order_fills_total 1" in metrics
    assert "titanx_submission_latency_seconds_count 2" in metrics
    return book


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("exercise", "verify"))
    parser.add_argument("snapshot", type=Path)
    parser.add_argument("--base", default="http://127.0.0.1:8081")
    args = parser.parse_args()
    if args.mode == "exercise":
        result = exercise(args.base)
        args.snapshot.write_text(json.dumps(result), encoding="utf-8")
        print("API enforced role and ownership checks, matched a precise trade, and exported metrics.")
    else:
        expected = json.loads(args.snapshot.read_text(encoding="utf-8"))
        assert call(args.base, "/api/v1/health")["ready"]
        assert call(args.base, "/api/v1/orderbook/AAPL") == expected
        print("Restart restored the same order book from PostgreSQL.")


if __name__ == "__main__":
    main()
