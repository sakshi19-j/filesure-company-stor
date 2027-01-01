import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from api.index import MAX_BODY_BYTES, app

client = TestClient(app)


def filing(filing_id, form, filed, financial_year=None, **fields):
    return {
        "id": filing_id,
        "form": form,
        "filed": filed,
        "financial_year": financial_year,
        **fields,
    }


def analyze(filings):
    return client.post(
        "/api/analyze",
        json={"company": "Example Company", "filings": filings},
    )


def test_analyzes_supplied_filings_and_keeps_source_values():
    source = Path(__file__).resolve().parents[1] / "public" / "filings.json"
    payload = json.loads(source.read_text(encoding="utf-8"))

    response = client.post("/api/analyze", json=payload)

    assert response.status_code == 200
    result = response.json()
    assert result["currency"] == "INR"
    assert sum(filing["id"] == "S1081" for filing in result["filings"]) == 1
    s1081 = next(item for item in result["filings"] if item["id"] == "S1081")
    assert s1081["filed"] == "2019-10-29"
    assert len(s1081["original_occurrences"]) == 2
    assert s1081["original"]["revenue"] == 214.7
    assert s1081["normalized"]["money_inr"]["revenue_inr"] == 21_470_000

    money = {item["id"]: item for item in result["filings"]}
    assert money["S1001"]["normalized"]["money_inr"]["capital_inr"] == 100_000
    assert money["S1077"]["normalized"]["money_inr"]["raised_inr"] == 4_500_000
    assert money["S1102"]["normalized"]["money_inr"]["amount_inr"] == 12_000_000

    years = {item["financial_year"]: item for item in result["accounts_by_year"]}
    assert years["2020-21"]["status"] == "missing"
    assert years["2021-22"]["selected_filing_id"] == "S1171"
    assert years["2021-22"]["superseded_filing_ids"] == ["S1166"]
    assert result["accounts_years_without_annual_return"] == [
        "2018-19",
        "2019-20",
        "2021-22",
        "2023-24",
        "2024-25",
    ]

    outliers = [issue for issue in result["issues"] if issue["code"] == "revenue_outlier"]
    assert [issue["filing_ids"] for issue in outliers] == [
        ["S1204", "S1239"],
        ["S1239", "S1266"],
    ]
    loan_issue = next(
        issue for issue in result["issues"]
        if issue["code"] == "loan_filing_order_conflict"
    )
    assert loan_issue["supporting_filing_ids"] == ["S1171", "S1204"]
    assert loan_issue["evidence"]["id_order_context"]["repaid_filing_id"] == "S1190"
    assert [
        item["filing_id"]
        for item in loan_issue["evidence"]["id_order_context"]["neighboring_filings"]
    ] == ["S1171", "S1204"]
    assert "not proof that a date is wrong" in loan_issue["message"]


def test_same_id_with_different_data_is_kept_and_reported():
    response = analyze(
        [
            filing("A1", "Accounts", "2024-10-01", "2023-24", unit="rupees", revenue=100),
            filing("A1", "Accounts", "2024-10-02", "2023-24", unit="rupees", revenue=200),
        ]
    )

    assert response.status_code == 200
    result = response.json()
    assert len(result["filings"]) == 2
    collision = next(issue for issue in result["issues"] if issue["code"] == "filing_id_collision")
    assert collision["filing_ids"] == ["A1"]
    assert collision["source_indices"] == [1, 2]


def test_equivalent_dates_are_deduplicated_but_original_occurrences_remain():
    source = filing(
        "A1", "Accounts", "29/10/2019", "2018-19",
        unit="lakhs", revenue=214.7, profit=18.2,
    )
    duplicate = {**source, "filed": "2019-10-29"}

    response = analyze([source, duplicate])

    assert response.status_code == 200
    result = response.json()
    assert len(result["filings"]) == 1
    assert result["filings"][0]["source_indices"] == [1, 2]
    assert len(result["filings"][0]["original_occurrences"]) == 2


def test_revenue_threshold_compares_previous_available_accounts_year():
    response = analyze(
        [
            filing("A1", "Accounts", "2019-10-01", "2018-19", unit="rupees", revenue=100),
            filing("A2", "Accounts", "2021-10-01", "2020-21", unit="rupees", revenue=10),
            filing("A3", "Accounts", "2022-10-01", "2021-22", unit="rupees", revenue=100),
        ]
    )

    assert response.status_code == 200
    result = response.json()
    outliers = [issue for issue in result["issues"] if issue["code"] == "revenue_outlier"]
    assert [issue["direction"] for issue in outliers] == [
        "at_least_10x_lower",
        "at_least_10x_higher",
    ]
    assert outliers[0]["financial_years"] == ["2018-19", "2020-21"]
    assert result["filings"][1]["normalized"]["money_inr"]["revenue_inr"] == 10


def test_money_units_normalize_to_integer_rupees_and_keep_original():
    response = analyze(
        [
            filing(
                "A1", "Accounts", "2022-10-01", "2021-22",
                unit="rupees", revenue=42, profit=3,
            ),
            filing(
                "A2", "Accounts", "2023-10-01", "2022-23",
                unit="lakhs", revenue=2.5, profit=0.25,
            ),
            filing(
                "A3", "Accounts", "2024-10-01", "2023-24",
                unit="crores", revenue=0.03, profit=0.001,
            ),
            filing(
                "L1", "Loan registered", "2024-11-01",
                lender="Example Bank", amount_inr=1200,
            ),
        ]
    )

    assert response.status_code == 200
    records = {item["id"]: item for item in response.json()["filings"]}
    assert records["A1"]["normalized"]["money_inr"]["revenue_inr"] == 42
    assert records["A2"]["normalized"]["money_inr"]["revenue_inr"] == 250_000
    assert records["A3"]["normalized"]["money_inr"]["revenue_inr"] == 300_000
    assert records["L1"]["normalized"]["money_inr"]["amount_inr"] == 1200
    assert records["A2"]["original"]["revenue"] == 2.5


def test_unmarked_multiple_accounts_are_not_silently_selected():
    response = analyze(
        [
            filing("A1", "Accounts", "2024-10-01", "2023-24", unit="rupees", revenue=100),
            filing("A2", "Accounts", "2024-11-01", "2023-24", unit="rupees", revenue=200),
        ]
    )

    assert response.status_code == 200
    year = response.json()["accounts_by_year"][0]
    assert year["status"] == "ambiguous"
    assert year["selected_filing_id"] is None


@pytest.mark.parametrize(
    ("body", "content_type", "status", "detail"),
    [
        (b"", "", 400, "Request body is empty"),
        (b"", "application/json", 400, "Request body is empty"),
        (b"{", "application/json", 400, "valid UTF-8 JSON"),
        (b"[]", "application/json", 422, "JSON object"),
        (
            b'{"company":"Example Company","filings":[]}',
            "application/json",
            422,
            "at least one filing",
        ),
        (b"{}", "text/plain", 415, "Content-Type"),
    ],
)
def test_invalid_request_messages(body, content_type, status, detail):
    response = client.post(
        "/api/analyze",
        content=body,
        headers={"content-type": content_type},
    )

    assert response.status_code == status
    assert detail in response.json()["detail"]


def test_wrong_filing_shape_has_a_clear_error():
    response = analyze([{"form": "Accounts"}])

    assert response.status_code == 422
    assert "filings[1].id" in response.json()["detail"]


def test_oversized_request_is_rejected_before_json_parsing():
    body = b'{"padding":"' + b"x" * MAX_BODY_BYTES + b'"}'

    response = client.post(
        "/api/analyze",
        content=body,
        headers={"content-type": "application/json"},
    )

    assert response.status_code == 413
    assert "1 MB limit" in response.json()["detail"]


def test_unknown_account_unit_is_reported_without_changing_amount():
    response = analyze(
        [
            filing(
                "A1", "Accounts", "2024-10-01", "2023-24",
                unit="thousands", revenue=100, profit=10,
            )
        ]
    )

    assert response.status_code == 422
    assert "unit must be rupees, lakhs, or crores" in response.json()["detail"]
