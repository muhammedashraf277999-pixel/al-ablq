import enum
import uuid
from datetime import datetime

from sqlalchemy import BigInteger, CheckConstraint, DateTime, Enum, ForeignKey, Index, String, func
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, relationship


class Base(DeclarativeBase):
    pass


class License(Base):
    """A plan / tier: Basic, Pro, Enterprise ..."""
    __tablename__ = "licenses"
    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    name: Mapped[str] = mapped_column(String(60), unique=True)
    storage_limit_bytes: Mapped[int] = mapped_column(BigInteger)
    max_file_size_bytes: Mapped[int] = mapped_column(BigInteger)
    __table_args__ = (CheckConstraint("storage_limit_bytes > 0 AND max_file_size_bytes > 0"),)


class Company(Base):
    __tablename__ = "companies"
    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    name: Mapped[str] = mapped_column(String(160))
    license_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("licenses.id"))
    # Counter kept in step with the files in the SAME transaction (and under a row lock). Active + pending reservations.
    used_storage_bytes: Mapped[int] = mapped_column(BigInteger, default=0)
    # Optional exception granted to one company; replaces the licence's limit (higher or lower) while set.
    custom_storage_limit_bytes: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    license: Mapped[License] = relationship()
    __table_args__ = (CheckConstraint("used_storage_bytes >= 0"),)

    @property
    def effective_limit(self) -> int:
        return self.custom_storage_limit_bytes if self.custom_storage_limit_bytes is not None else self.license.storage_limit_bytes


class FileStatus(str, enum.Enum):
    pending = "Pending"
    active = "Active"


class CompanyFile(Base):
    __tablename__ = "company_files"
    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("companies.id"), index=True)
    object_key: Mapped[str] = mapped_column(String(600), unique=True)
    filename: Mapped[str] = mapped_column(String(255))
    content_type: Mapped[str] = mapped_column(String(255))
    size_bytes: Mapped[int] = mapped_column(BigInteger)          # declared size while Pending, verified size once Active
    uploaded_by: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True))
    status: Mapped[FileStatus] = mapped_column(Enum(FileStatus, name="file_status"), default=FileStatus.pending)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    __table_args__ = (CheckConstraint("size_bytes > 0"), Index("company_files_status_idx", "company_id", "status", "created_at"))
