import uvicorn

from .main import create_app

if __name__ == "__main__":
    uvicorn.run(create_app(), host="0.0.0.0", port=8090, log_level="warning", access_log=False)   # no access log: URLs carry signatures
