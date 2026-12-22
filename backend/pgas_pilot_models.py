"""Private pilot only. Never referenced from the legacy PGAS registry."""

from sqlalchemy import Column, ForeignKey, Integer, LargeBinary, String, Text
from database import Base


class PilotDocument(Base):
    __tablename__ = "pgas_pilot_docs"
    id = Column(String, primary_key=True)
    batch = Column(String, nullable=False, index=True)
    owner = Column(Integer, nullable=False)
    revision = Column(Integer, nullable=False, default=1)
    data = Column(Text, nullable=False)
    __mapper_args__ = {"version_id_col": revision}


class PilotSettings(Base):
    __tablename__ = "pgas_pilot_settings"
    id = Column(Integer, primary_key=True)
    revision = Column(Integer, nullable=False, default=1)
    signers = Column(Text, nullable=False)
    __mapper_args__ = {"version_id_col": revision}


class PilotFile(Base):
    __tablename__ = "pgas_pilot_files"
    id = Column(String, ForeignKey("pgas_pilot_docs.id"), primary_key=True)
    content = Column(LargeBinary, nullable=False)
