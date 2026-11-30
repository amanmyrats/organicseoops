"""Reuse of exact current source bindings inside one service call (CI-00 speed fix).

Services fence each slow step by re-reading the project's source binding (membership,
role, verification, competitor selection) and comparing it with the first read. The
fences nest, so one call repeated the same permission queries hundreds of times.

Inside an open scope, a binding read through ``reuse`` returns a copy of the first
result instead. The scope stays exact where data can change:
- every SQL statement other than SELECT/SAVEPOINT/RELEASE empties the cache, so each
  write (including a rollback to a savepoint) is followed by fresh reads;
- every artifact storage operation, network fetch and AI provider request empties the cache
  before and after, and nothing is cached while one runs (so checkpoints called back from
  inside a fetch always read afresh);
- a value computed while the cache was emptied is not stored;
- errors are never cached, and an error leaving a scoped call empties the cache.
Outside a scope nothing is cached. Job rows, cancellations, usage and billing checks
never go through ``reuse``.
"""
import json
from contextlib import ExitStack
from contextvars import ContextVar
from copy import deepcopy
from functools import wraps

from django.db import connection


_state = ContextVar("organicseoops_read_scope", default=None)
_UNCHANGING = ("SELECT", "SAVEPOINT", "RELEASE")


class _Scope:
    __slots__ = ("values", "generation", "io_depth")

    def __init__(self):
        self.values = {}
        self.generation = 0
        self.io_depth = 0

    def clear(self):
        self.values.clear()
        self.generation += 1


def clear():
    scope = _state.get()
    if scope is not None:
        scope.clear()


def _clear_on_change(execute, sql, params, many, context):
    if str(sql).lstrip()[:9].upper().startswith(_UNCHANGING):
        return execute(sql, params, many, context)
    clear()
    try:
        return execute(sql, params, many, context)
    finally:
        clear()


def boundary(func):
    """Storage and network operations: reads before and after them are never reused."""
    @wraps(func)
    def wrapper(*args, **kwargs):
        scope = _state.get()
        if scope is None:
            return func(*args, **kwargs)
        scope.clear()
        scope.io_depth += 1
        try:
            return func(*args, **kwargs)
        finally:
            scope.io_depth -= 1
            scope.clear()
    return wrapper


def scoped(func):
    """Open one reuse scope for this call; a nested call shares the outer scope."""
    @wraps(func)
    def wrapper(*args, **kwargs):
        if _state.get() is not None:
            try:
                return func(*args, **kwargs)
            except BaseException:
                clear()
                raise
        token = _state.set(_Scope())
        try:
            with ExitStack() as stack:
                stack.enter_context(connection.execute_wrapper(_clear_on_change))
                return func(*args, **kwargs)
        finally:
            _state.reset(token)
    return wrapper


def actor_key(actor):
    return (getattr(actor, "pk", None), bool(getattr(actor, "is_active", False)),
            bool(getattr(actor, "is_authenticated", False)))


def reuse(key, compute):
    scope = _state.get()
    if scope is None or scope.io_depth:
        return compute()
    key = json.dumps(key, sort_keys=True, default=str, separators=(",", ":"))
    if key in scope.values:
        return deepcopy(scope.values[key])
    generation = scope.generation
    value = compute()
    if scope.generation == generation:
        scope.values[key] = deepcopy(value)
    return value
