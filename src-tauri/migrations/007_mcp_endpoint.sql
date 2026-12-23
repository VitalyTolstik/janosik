-- Remember the last local endpoint while keeping the credential itself private.
ALTER TABLE DesktopProfile ADD COLUMN mcpPort INTEGER CHECK(mcpPort IN (3847,3848,3849));
