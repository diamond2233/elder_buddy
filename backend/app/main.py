from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

app = FastAPI(title="Saathi API")

# DEVELOPMENT ONLY: allow every origin so the phone/WebView can reach the API.
# Before going live, replace "*" with the real list of allowed origins.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/health")
def health():
    # Simple check that the server is running
    return {"status": "ok", "app": "Saathi"}
