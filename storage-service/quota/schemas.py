import uuid
from pydantic import BaseModel, Field


class UploadRequest(BaseModel):
    filename: str = Field(min_length=1, max_length=255)
    content_type: str = Field(min_length=3, max_length=255)
    size_bytes: int = Field(gt=0)
    model_config = {"extra": "forbid"}          # company_id is never accepted from the client


class UploadResponse(BaseModel):
    file_id: uuid.UUID
    url: str
    method: str
    headers: dict[str, str]
    expires_in: int


class UsageResponse(BaseModel):
    used_bytes: int
    limit_bytes: int
    max_file_size_bytes: int
    percent: float
    license: str


class LicenseChange(BaseModel):
    license_id: uuid.UUID
    custom_storage_limit_bytes: int | None = Field(default=None, gt=0)
    model_config = {"extra": "forbid"}


class PlanLimits(BaseModel):
    storage_limit_bytes: int | None = Field(default=None, gt=0)
    max_file_size_bytes: int | None = Field(default=None, gt=0)
    model_config = {"extra": "forbid"}
