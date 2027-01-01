# Company story from filings

Live: https://filesure-company-stor.vercel.app

Turns a made-up company's filings into a story a business owner can read quickly.

## How it works
Sample or uploaded JSON -> FastAPI (POST /api/analyze) checks and cleans it -> React shows it.
No database, because nothing needs to be saved.

## Data decisions
- Amounts in rupees, lakhs and crores are converted to rupees.
- The duplicate filing S1081 is counted once.
- The revised 2021-22 accounts are used; the original is kept.
- 2020-21 has no accounts and is shown as a gap, not zero.
- Revenue jumps of 10x or more are flagged, not changed.
- The loan repayment dated before its registration is flagged.

## Limits
- Input must follow the sample JSON format, up to 1 MB.
- Flags are prompts to check, not proof of an error.

## Run locally
    npm install
    python -m venv .venv
    .\.venv\Scripts\python.exe -m pip install -r requirements.txt
    .\.venv\Scripts\python.exe -m uvicorn api.index:app --reload
    npm run dev   (in a second terminal)
