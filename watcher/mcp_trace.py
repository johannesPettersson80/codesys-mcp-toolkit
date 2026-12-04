# -*- coding: utf-8 -*-
# CODESYS Trace in the simulation: a trace object records variables every cycle of a
# task; the data comes back as a table. Uses CODESYS's trace script driver
# (se.trace.create, open_editor().download/start/save), only while CODESYS's own
# simulation runs (mcp_sim checks the device is in simulation mode).
#
# Keep this file ASCII-only (IronPython 2.7 inside CODESYS).
import os

import mcp_ops
import mcp_sim
from mcp_ops import Ctx, OpError, name_of


import scriptengine as se


def _find(c, name):
    for ch in c.app.get_children(True):
        if name_of(ch).lower() == name.lower():
            return ch
    return None


def _first_task(c):
    for ch in c.app.get_children(True):
        try:
            if ch.is_task:
                return ch
        except Exception:
            pass
    return None


def _flags():
    from System.Reflection import BindingFlags as BF
    return BF.Instance | BF.Public | BF.NonPublic


def _record_edit(c, name, diagrams, buffer_size):
    """Changes what the trace script driver can't reach, on the trace's own record:
    - diagrams: a trace made by trace.create (or by CODESYS before diagrams existed) is in
      legacy mode, where diagrams can't be added or cleared. CODESYS's trace editor
      switches it with AssureDiagramConfiguration when it opens the trace; done here.
    - buffer_size: the record's uiBufferEntries (the script driver of 3.5.21 has no property).
    Returns the buffer size set, or None."""
    obj = _find(c, name)
    try:
        import System
    except ImportError:
        return obj.fake_record_edit(diagrams, buffer_size)  # the test fake
    import mcp_visu
    mgr = mcp_visu._object_mgr()
    mo = mgr.GetObjectToModify(c.proj.handle, obj.guid)
    ok = False
    try:
        rec = mo.Object.Record
        if diagrams:
            m = rec.GetType().GetMethod("AssureDiagramConfiguration", _flags())
            if m is None:
                raise OpError("unavailable", "This CODESYS's trace can't be switched to diagrams from a script; open %s once in the trace editor and try again." % name)
            m.Invoke(rec, None)
        if buffer_size:
            rec.uiBufferEntries = System.UInt32(int(buffer_size))
        ok = True
    finally:
        mgr.SetObject(mo, ok, None)
    return int(buffer_size) if buffer_size else None


def _buffer_entries(c, name):
    obj = _find(c, name)
    try:
        import System  # noqa: F401
    except ImportError:
        return getattr(obj, "buffer_entries", None)
    try:
        import mcp_visu
        return int(mcp_visu._object_mgr().GetObjectToRead(c.proj.handle, obj.guid).Object.Record.uiBufferEntries)
    except Exception:
        return None


def _enum(sample, value, what):
    """Sets an enum property by its name: .NET Enum.Parse in CODESYS, the plain name
    under the test fake (no System module there)."""
    try:
        import System
    except ImportError:
        return value
    t = sample.GetType()
    try:
        return System.Enum.Parse(t, value, True)
    except Exception:
        raise OpError("bad_args", "%s must be one of %s, not %s." % (what, ", ".join(System.Enum.GetNames(t)), value))


def _add_variable(tr, v):
    tv = tr.variable_list.add()
    tv.variable_name = v["name"]
    if v.get("color") is not None:
        tv.graph_color = v["color"]
    if v.get("type"):
        tv.graph_type = _enum(tv.graph_type, v["type"], "The graph type of %s" % v["name"])
    try:
        tv.enabled = True
    except Exception:
        pass
    return tv


def _add_diagram(tr, spec):
    d = tr.diagrams.add()
    d.name = spec["name"]
    ax = d.y_axis
    fixed = spec.get("fixed")
    if fixed:
        ax.mode = _enum(ax.mode, "Fixed", "The axis mode")
        ax.min_val = float(fixed["min"])
        ax.max_val = float(fixed["max"])
        if fixed.get("tick"):
            ax.tickmark_fixed_spacing = True
            ax.tickmark_fixed_distance = float(fixed["tick"])
            ax.tickmark_fixed_subdivisions = 1
        ax.draw_grid = True
    if spec.get("axis_label"):
        ax.description = spec["axis_label"]
        ax.draw_description = True
    names = []
    for v in spec["variables"]:
        d.add_diagram_variable(_add_variable(tr, v), True)
        names.append(v["name"])
    return {"name": spec["name"], "fixed": bool(fixed), "variables": names}


def _kept(c, name, tr, given):
    """What an edited trace keeps, for the answer (best effort: names vary by version).
    Settings this call changes (given) are left out."""
    out = {}
    for a in ("every_n_cycles", "trigger_enabled", "trigger_variable", "record_condition", "post_trigger_samples"):
        if a in given:
            continue
        try:
            v = getattr(tr, a)
        except Exception:
            continue
        if a == "record_condition" and (v is None or str(v) == ""):
            out[a] = "(none)"  # shown too, so the answer proves it was kept
        elif v is not None and v != "":
            out[a] = v if isinstance(v, (bool, int, float)) else str(v)
    if "buffer_size" not in given:
        n = _buffer_entries(c, name)
        if n is not None:
            out["buffer_size"] = n
    return out


def op_trace_setup(args):
    c = Ctx()
    if not hasattr(se, "trace"):
        raise OpError("unavailable", "This CODESYS has no trace scripting.")
    name = args["name"]
    task = args.get("task")
    diagrams = args.get("diagrams") or []
    buffer_size = args.get("buffer_size")
    old = _find(c, name)
    edited = bool(args.get("in_place") and old is not None)
    if edited:
        if not getattr(old, "is_trace_object", False):
            raise OpError("bad_args", "%s is not a trace object; pick another name or leave out inPlace." % name)
        if not diagrams:
            # The old diagrams go with their variables: one diagram for the list.
            diagrams = [{"name": "Diagram", "variables": [{"name": v} for v in args["variables"]]}]
        _record_edit(c, name, True, buffer_size)
        tr = _find(c, name)
        if task:
            tr.task_name = task
        else:
            task = str(tr.task_name)
        tr.diagrams.clear()
        tr.variable_list.clear()
    else:
        if old is not None:
            old.remove()
        if not task:
            t = _first_task(c)
            if t is None:
                raise OpError("not_found", "The application has no task to record in.")
            task = name_of(t)
        se.trace.create(c.app, name, task)
        if diagrams or buffer_size:
            _record_edit(c, name, bool(diagrams), buffer_size)
        tr = _find(c, name)
    out = {"name": name, "task": task, "edited": edited}
    if diagrams:
        out["diagrams"] = [_add_diagram(tr, d) for d in diagrams]
        variables = [n for d in out["diagrams"] for n in d["variables"]]
    else:
        variables = list(args["variables"])
        for v in variables:
            tv = tr.variable_list.add()
            tv.variable_name = v
    out["variables"] = variables
    if args.get("every_n_cycles"):
        try:
            tr.every_n_cycles = int(args["every_n_cycles"])
        except Exception:
            pass
    if buffer_size:
        out["buffer"] = {"set": True, "value": int(buffer_size)}
    if edited:
        out["kept"] = _kept(c, name, tr, [k for k in ("every_n_cycles", "buffer_size") if args.get(k)])
    out["saved"] = c.save_if(args)
    return out


def op_trace_record(args):
    c = Ctx()
    mcp_sim._online()  # raises unless the simulation runs
    obj = _find(c, args["name"])
    if obj is None:
        raise OpError("not_found", "No trace named %s. Set it up with trace_setup before starting the simulation." % args["name"])
    if not hasattr(obj, "open_editor"):
        raise OpError("unavailable", "%s is not a trace this CODESYS can record from a script." % args["name"])
    ed = obj.open_editor()
    ed.download()
    ed.start()
    mcp_sim._pause(int(args.get("ms") or 3000))
    path = args["path"]
    folder = os.path.dirname(path)
    if folder and not os.path.isdir(folder):
        os.makedirs(folder)
    ed.save(path)
    try:
        ed.stop()
    except Exception:
        pass
    return {"path": path}


mcp_ops.OPS["trace.setup"] = mcp_sim._locked(op_trace_setup)
mcp_ops.OPS["trace.record"] = op_trace_record
# The visualization builder changes the project too: not while the simulation runs.
for _op in ("visu.build", "visu.manager"):
    if _op in mcp_ops.OPS:
        mcp_ops.OPS[_op] = mcp_sim._locked(mcp_ops.OPS[_op])
