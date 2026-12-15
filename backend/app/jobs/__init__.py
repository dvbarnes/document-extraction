"""Durable asynchronous extraction jobs.

PostgreSQL holds the authoritative state of every run and stage. Celery and
Redis only carry "please look at run X" messages, and losing any of them is
safe: the recovery sweep re-sends work that the database says is still due.
"""
