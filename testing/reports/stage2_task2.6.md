# Stage 2 - Task 2.6: backup naming, rename, delete

## What was tested
- fs.backup() creates exactly one backup file with a timestamped name matching the expected pattern.
- fs.rename() moves the source to a new name: new path exists, old path gone, content unchanged.
- fs.delete() removes the renamed file.
