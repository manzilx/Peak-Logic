from pydantic import BaseModel


class Settings(BaseModel):
    app_name: str = "SchedulePro Scheduler Engine"
    version: str = "0.0.0"


settings = Settings()
