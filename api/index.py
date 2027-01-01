import json
import re
from datetime import datetime
from decimal import Decimal, DecimalException

from fastapi import FastAPI, HTTPException, Request

MAX_BODY_BYTES = 1_000_000
UNIT_FACTORS = {
    "rupees": Decimal("1"),
    "lakhs": Decimal("100000"),
    "crores": Decimal("10000000"),
}
RUPEE_FIELDS = ("capital_inr", "raised_inr", "amount_inr")
FINANCIAL_YEAR_PATTERN = re.compile(r"^(\d{4})-(\d{2})$")

app = FastAPI()


class InputError(ValueError):
    pass


def normalize_date(value, source_index):
    if not isinstance(value, str):
        raise InputError(f"filings[{source_index}].filed must be a date string.")
    for date_format in ("%Y-%m-%d", "%d/%m/%Y"):
        try:
            return datetime.strptime(value, date_format).date().isoformat()
        except ValueError:
            pass
    raise InputError(
        f"filings[{source_index}].filed must use YYYY-MM-DD or DD/MM/YYYY."
    )


def financial_year_start(value, source_index):
    if not isinstance(value, str):
        raise InputError(
            f"filings[{source_index}].financial_year must use YYYY-YY."
        )
    match = FINANCIAL_YEAR_PATTERN.fullmatch(value)
    if not match or int(match.group(2)) != (int(match.group(1)) + 1) % 100:
        raise InputError(
            f"filings[{source_index}].financial_year must use consecutive years, such as 2016-17."
        )
    return int(match.group(1))


def integer_rupees(value, factor, field, source_index):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise InputError(f"filings[{source_index}].{field} must be a number.")
    try:
        amount = Decimal(str(value)) * factor
        if not amount.is_finite() or amount != amount.to_integral_value():
            raise InputError(
                f"filings[{source_index}].{field} must convert to whole rupees."
            )
    except DecimalException as exc:
        raise InputError(
            f"filings[{source_index}].{field} is not a valid amount."
        ) from exc
    return int(amount)


def normalize_filing(source, source_index):
    if not isinstance(source, dict):
        raise InputError(f"filings[{source_index}] must be an object.")
    filing_id = source.get("id")
    form = source.get("form")
    if not isinstance(filing_id, str) or not filing_id.strip():
        raise InputError(f"filings[{source_index}].id must be a non-empty string.")
    if not isinstance(form, str) or not form.strip():
        raise InputError(f"filings[{source_index}].form must be a non-empty string.")

    filed = normalize_date(source.get("filed"), source_index)
    financial_year = source.get("financial_year")
    if financial_year is not None:
        financial_year_start(financial_year, source_index)

    is_accounts = form.strip().casefold() == "accounts"
    if is_accounts and financial_year is None:
        raise InputError(
            f"filings[{source_index}].financial_year is required for accounts."
        )

    money = {}
    for field in RUPEE_FIELDS:
        if field in source:
            money[field.removesuffix("_inr") + "_inr"] = integer_rupees(
                source[field], Decimal("1"), field, source_index
            )

    if is_accounts:
        account_fields = ("revenue", "profit")
        if any(field in source for field in account_fields):
            unit = source.get("unit")
            if not isinstance(unit, str) or unit.casefold() not in UNIT_FACTORS:
                raise InputError(
                    f"filings[{source_index}].unit must be rupees, lakhs, or crores."
                )
            factor = UNIT_FACTORS[unit.casefold()]
            for field in account_fields:
                if field in source:
                    money[f"{field}_inr"] = integer_rupees(
                        source[field], factor, field, source_index
                    )

    canonical_source = dict(source)
    canonical_source["filed"] = filed
    return {
        "id": filing_id,
        "form": form,
        "filed": filed,
        "financial_year": financial_year,
        "original": dict(source),
        "normalized": {"money_inr": money},
        "source_indices": [source_index],
        "original_occurrences": [
            {"source_index": source_index, "original": dict(source)}
        ],
        "_canonical_source": canonical_source,
    }


def filing_id_number(filing_id):
    match = re.fullmatch(r"([A-Za-z]+)(\d+)", filing_id)
    if not match:
        return None
    return match.group(1).upper(), int(match.group(2))


def analyze_payload(payload):
    if not isinstance(payload, dict):
        raise InputError("The request body must be a JSON object.")
    company = payload.get("company")
    if not isinstance(company, str) or not company.strip():
        raise InputError("company must be a non-empty string.")
    sources = payload.get("filings")
    if not isinstance(sources, list):
        raise InputError("filings must be an array.")
    if not sources:
        raise InputError("filings must contain at least one filing.")

    filings = []
    records_by_id = {}
    for source_index, source in enumerate(sources, start=1):
        filing = normalize_filing(source, source_index)
        filing_id = filing["id"]
        signature = json.dumps(
            filing["_canonical_source"],
            sort_keys=True,
            separators=(",", ":"),
            allow_nan=False,
        )
        same_id = records_by_id.setdefault(filing_id, {})
        existing = same_id.get(signature)
        if existing:
            existing["source_indices"].append(source_index)
            existing["original_occurrences"].append(
                {"source_index": source_index, "original": dict(source)}
            )
        else:
            same_id[signature] = filing
            filings.append(filing)

    issues = []
    for filing_id, variants_by_signature in records_by_id.items():
        variants = list(variants_by_signature.values())
        if len(variants) > 1:
            issues.append(
                {
                    "code": "filing_id_collision",
                    "severity": "review",
                    "filing_ids": [filing_id],
                    "source_indices": [
                        index
                        for variant in variants
                        for index in variant["source_indices"]
                    ],
                    "message": "This filing ID has different source records; all variants were kept.",
                }
            )
        for variant in variants:
            if len(variant["source_indices"]) > 1:
                issues.append(
                    {
                        "code": "duplicate_filing_deduplicated",
                        "severity": "info",
                        "filing_ids": [filing_id],
                        "source_indices": variant["source_indices"],
                        "message": "Equivalent records were collapsed after date normalization.",
                    }
                )

    filings.sort(key=lambda item: (item["filed"], item["id"], item["source_indices"][0]))
    accounts = {}
    annual_returns = {}
    for filing in filings:
        year = filing["financial_year"]
        form = filing["form"].strip().casefold()
        if form == "accounts":
            accounts.setdefault(year, []).append(filing)
        elif form == "annual return" and year is not None:
            annual_returns.setdefault(year, []).append(filing)

    account_year_numbers = {
        financial_year_start(year, 0) for year in accounts
    }
    missing_years = []
    if account_year_numbers:
        for start in range(min(account_year_numbers), max(account_year_numbers) + 1):
            year = f"{start}-{(start + 1) % 100:02d}"
            if year not in accounts:
                missing_years.append(year)

    accounts_by_year = []
    selected_accounts = []
    for year in sorted(
        accounts, key=lambda value: financial_year_start(value, 0)
    ):
        year_filings = accounts[year]
        revisions = [
            filing
            for filing in year_filings
            if isinstance(filing["original"].get("note"), str)
            and filing["original"]["note"].strip().casefold() == "revised"
        ]
        selected = None
        if revisions:
            selected = max(revisions, key=lambda filing: (filing["filed"], filing["id"]))
        elif len(year_filings) == 1:
            selected = year_filings[0]
        else:
            issues.append(
                {
                    "code": "multiple_accounts_without_revision",
                    "severity": "review",
                    "filing_ids": [filing["id"] for filing in year_filings],
                    "financial_year": year,
                    "message": "Multiple accounts filings exist, but none is marked Revised; no filing was selected.",
                }
            )

        if selected:
            selected_accounts.append((year, selected))
        annual_ids = [filing["id"] for filing in annual_returns.get(year, [])]
        accounts_by_year.append(
            {
                "financial_year": year,
                "status": "reported" if selected else "ambiguous",
                "filing_ids": [filing["id"] for filing in year_filings],
                "selected_filing_id": selected["id"] if selected else None,
                "superseded_filing_ids": [
                    filing["id"]
                    for filing in year_filings
                    if selected and filing is not selected
                ],
                "annual_return_ids": annual_ids,
                "annual_return_status": "present" if annual_ids else "missing",
            }
        )

    for year in missing_years:
        annual_ids = [filing["id"] for filing in annual_returns.get(year, [])]
        accounts_by_year.append(
            {
                "financial_year": year,
                "status": "missing",
                "filing_ids": [],
                "selected_filing_id": None,
                "superseded_filing_ids": [],
                "annual_return_ids": annual_ids,
                "annual_return_status": "present" if annual_ids else "missing",
            }
        )
    accounts_by_year.sort(
        key=lambda item: financial_year_start(item["financial_year"], 0)
    )
    accounts_without_returns = [
        year
        for year in sorted(
            accounts, key=lambda value: financial_year_start(value, 0)
        )
        if not annual_returns.get(year)
    ]

    previous_year = None
    previous_filing = None
    previous_revenue = None
    for year, filing in selected_accounts:
        revenue = filing["normalized"]["money_inr"].get("revenue_inr")
        if revenue is None:
            continue
        if previous_revenue is not None and previous_revenue > 0:
            if revenue * 10 <= previous_revenue:
                direction = "at_least_10x_lower"
            elif revenue >= previous_revenue * 10:
                direction = "at_least_10x_higher"
            else:
                direction = None
            if direction:
                issues.append(
                    {
                        "code": "revenue_outlier",
                        "severity": "review",
                        "filing_ids": [previous_filing["id"], filing["id"]],
                        "financial_years": [previous_year, year],
                        "direction": direction,
                        "previous_revenue_inr": previous_revenue,
                        "revenue_inr": revenue,
                        "message": "Revenue changed by at least 10x from the previous available accounts year; values were not changed.",
                    }
                )
        previous_year, previous_filing, previous_revenue = year, filing, revenue

    repayments = [
        filing for filing in filings
        if filing["form"].strip().casefold() == "loan repaid"
    ]
    registrations = [
        filing for filing in filings
        if filing["form"].strip().casefold() == "loan registered"
    ]
    for repayment in repayments:
        repaid_original = repayment["original"]
        repaid_lender = repaid_original.get("lender")
        repaid_amount = repayment["normalized"]["money_inr"].get("amount_inr")
        if repaid_lender is None or repaid_amount is None:
            continue
        for registration in registrations:
            registered_original = registration["original"]
            registered_amount = registration["normalized"]["money_inr"].get(
                "amount_inr"
            )
            if (
                registered_original.get("lender") != repaid_lender
                or registered_amount != repaid_amount
                or registration["filed"] <= repayment["filed"]
            ):
                continue

            current_number = filing_id_number(repayment["id"])
            lower_ids = []
            upper_ids = []
            if current_number:
                for candidate in filings:
                    candidate_number = filing_id_number(candidate["id"])
                    if (
                        candidate_number
                        and candidate_number[0] == current_number[0]
                        and candidate["id"] != repayment["id"]
                    ):
                        if candidate_number[1] < current_number[1]:
                            lower_ids.append((candidate_number[1], candidate))
                        elif candidate_number[1] > current_number[1]:
                            upper_ids.append((candidate_number[1], candidate))
            neighbors = []
            if lower_ids:
                neighbors.append(max(lower_ids, key=lambda pair: pair[0])[1])
            if upper_ids:
                neighbors.append(min(upper_ids, key=lambda pair: pair[0])[1])
            message = (
                f"The matching repayment filing {repayment['id']} ({repayment['filed']}) "
                f"predates registration filing {registration['id']} ({registration['filed']})."
            )
            if neighbors and all(item["filed"] > repayment["filed"] for item in neighbors):
                neighbor_ids = ", ".join(item["id"] for item in neighbors)
                message += (
                    f" {repayment['id']}'s ID falls between nearby filings "
                    f"{neighbor_ids}, which have later dates."
                )
            message += " Review this timeline inconsistency; it is not proof that a date is wrong."
            issues.append(
                {
                    "code": "loan_filing_order_conflict",
                    "severity": "review",
                    "filing_ids": [registration["id"], repayment["id"]],
                    "supporting_filing_ids": [item["id"] for item in neighbors],
                    "evidence": {
                        "registered_filed": registration["filed"],
                        "repaid_filed": repayment["filed"],
                        "id_order_context": {
                            "repaid_filing_id": repayment["id"],
                            "neighboring_filings": [
                                {"filing_id": item["id"], "filed": item["filed"]}
                                for item in neighbors
                            ],
                        },
                    },
                    "message": message,
                }
            )

    for filing in filings:
        filing.pop("_canonical_source")

    return {
        "company": company,
        "currency": "INR",
        "filings": filings,
        "accounts_by_year": accounts_by_year,
        "missing_accounts_years": missing_years,
        "accounts_years_without_annual_return": accounts_without_returns,
        "issues": issues,
    }


def reject_json_constant(value):
    raise ValueError(f"Invalid JSON constant: {value}")


@app.post("/api/analyze")
async def analyze(request: Request):
    content_length = request.headers.get("content-length")
    if content_length:
        try:
            if int(content_length) > MAX_BODY_BYTES:
                raise HTTPException(
                    status_code=413,
                    detail="Request body exceeds the 1 MB limit.",
                )
        except ValueError as exc:
            raise HTTPException(
                status_code=400, detail="Content-Length must be a valid integer."
            ) from exc

    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > MAX_BODY_BYTES:
            raise HTTPException(
                status_code=413, detail="Request body exceeds the 1 MB limit."
            )
        body.extend(chunk)
    if not body.strip():
        raise HTTPException(
            status_code=400,
            detail="Request body is empty; send a JSON object with company and filings.",
        )
    content_type = request.headers.get("content-type", "")
    if content_type.split(";", 1)[0].strip().casefold() != "application/json":
        raise HTTPException(status_code=415, detail="Content-Type must be application/json.")

    try:
        payload = json.loads(body.decode("utf-8"), parse_constant=reject_json_constant)
    except (UnicodeDecodeError, json.JSONDecodeError, ValueError) as exc:
        raise HTTPException(
            status_code=400, detail="Request body must be valid UTF-8 JSON."
        ) from exc

    try:
        return analyze_payload(payload)
    except InputError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
