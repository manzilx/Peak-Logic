from pydantic import BaseModel


class RunCpmRequest(BaseModel):
    project_id: str


class RunCpmResponse(BaseModel):
    project_id: str
    status: str
    project_finish: str | None = None
    errors: list[str] | None = None
