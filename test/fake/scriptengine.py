# Fake CODESYS scriptengine for running the real watcher under CPython 3 in tests.
# Mirrors the parts of the API the watcher uses; behaviour hooks:
#   implementation text containing "__HANG__"  -> replace() blocks forever
#   implementation text containing "__CRASH__" -> the process exits
#   implementation text containing "ERROR_HERE" -> build() reports an error there
import json
import os
import time
import uuid

FAKE = True

G_POU = "6f9dac99-8de1-4efc-8465-68ac443b7d08"
G_METHOD = "f8a58466-d7f6-439f-bbb8-d4600e41d099"
G_PROP = "5a3b8626-d3e9-4f37-98b5-66420063d91e"
G_ACC = "792f2eb6-721e-4e64-ba20-bc98351056db"
G_ACTION = "8ac092e5-3128-4e26-9e7e-11016c6684f2"
G_DUT = "2db5746d-d284-4425-9f7f-2663a34b0ebc"
G_GVL = "ffbfa93a-b94d-45fc-a329-229860183b1d"
G_ITF = "6654496c-404d-479a-aad2-8551054e5f1e"
G_ITF_METHOD = "f89f7675-27f1-46b3-8abb-b7da8e774ffd"
G_TASKCFG = "ae1de277-a207-4a28-9efb-456c06bd52f3"
G_TASK = "98a2708a-9b18-4f31-82ed-a1465b24fa2d"
G_LIBMAN = "adb5cb65-8e1d-4a00-b70a-375ea27582f3"
G_DEVICE = "225bfe47-7336-4dbc-9419-4105a7c831fa"
G_PLCLOGIC = "40b404f9-e5dc-42c6-907f-c89f4a517386"
G_APP = "639b491f-5557-464c-af91-1471bac9f549"
G_FOLDER = "738bea1e-99bb-4f04-90bb-a7a567e74e3a"


class _Enum(object):
    def __init__(self, name, value):
        self.name, self.value = name, value

    def __or__(self, other):
        return _Enum(self.name + "|" + other.name, self.value | other.value)

    def __str__(self):
        return self.name


class VersionUpdateFlags(object):
    NoUpdates = _Enum("NoUpdates", 1)
    SilentMode = _Enum("SilentMode", 2)
    UpdateAll = _Enum("UpdateAll", 4)


class PouType(object):
    Program = "Program"
    FunctionBlock = "FunctionBlock"
    Function = "Function"


class DutType(object):
    Structure = "Structure"
    Enumeration = "Enumeration"
    Alias = "Alias"
    Union = "Union"


class KindOfTask(object):
    Cyclic = "Cyclic"
    Freewheeling = "Freewheeling"
    Event = "Event"
    ExternalEvent = "ExternalEvent"
    Status = "Status"


class PromptHandling(object):
    LogSimplePrompts = _Enum("LogSimplePrompts", 2)


class _Text(object):
    def __init__(self, text):
        self.text = text

    def replace(self, new):
        if "__HANG__" in new:
            time.sleep(3600)
        if "__CRASH__" in new:
            os._exit(3)
        self.text = new
        _mark_dirty()


class OnlineChangeOption(object):
    Never = "Never"


class ResetOption(object):
    Warm = "Warm"
    Cold = "Cold"


class _OnlineApp(object):
    """Simulation of the fake's sample project: each cycle counts PLC_PRG.nCount up."""

    def __init__(self, app):
        self.app = app
        self.is_logged_in = False
        self.application_state = "stop"
        self.operation_state = "program_loaded"
        self.values = {"PLC_PRG.nCount": "INT#0", "GVL_IO.rLevel": "REAL#0"}
        self.forced = {}
        self.prepared = {}

    def login(self, option, delete_foreign):
        device = self.app
        while device is not None and not device.is_device:
            device = device.parent
        if device is None or not device.get_simulation_mode():
            raise RuntimeError("FAKE: this login would have reached a controller")
        self.is_logged_in = True

    def logout(self):
        self.is_logged_in = False

    def start(self):
        # As CODESYS: start only from stop (not while running, not after single cycles).
        if self.application_state != "stop":
            raise RuntimeError("Cannot start if application state is %s" % self.application_state)
        self.application_state = "run"

    def stop(self):
        # CODESYS's online.stop() now and then hangs for a minute; the watcher uses the Stop command.
        raise RuntimeError("FAKE: use the Stop command (stopactiveapp), online.stop() can hang")

    def reset(self, option, force):
        self.values["PLC_PRG.nCount"] = "INT#0"
        self.forced = {}

    def read_value(self, name):
        if name not in self.values:
            raise ValueError("Unknown expression")
        return self.forced.get(name, self.values[name])

    def read_values(self, names):
        return [self.read_value(n) for n in names]

    def set_prepared_value(self, name, value):
        self.prepared[name] = value

    def write_prepared_values(self):
        self.values.update(self.prepared)
        self.prepared = {}

    def force_prepared_values(self):
        for name, value in self.prepared.items():
            if value == online.UNFORCE:
                self.forced.pop(name, None)
            else:
                self.forced[name] = value
        self.prepared = {}

    def unforce_all_values(self):
        self.forced = {}

    def halt(self):
        self.application_state = "stop"

    def cycle(self):
        self.application_state = "single_cycle"
        if "PLC_PRG.nCount" not in self.forced:
            self.values["PLC_PRG.nCount"] = "INT#%d" % (int(self.values["PLC_PRG.nCount"].split("#")[1]) + 1)


class _Online(object):
    UNFORCE = "<unforce>"
    active = None

    def create_online_application(self, app):
        self.active = _OnlineApp(app)
        if projects.primary is not None and projects.primary.online_to_controller:
            # The user's window is already logged in to a real controller (attach mode).
            self.active.is_logged_in = True
        return self.active


online = _Online()


class _Command(object):
    def __init__(self, fn):
        self.execute = fn


class _Commands(object):
    def __getitem__(self, tokens):
        if tuple(tokens) == ("online", "singlecycleactiveapp"):
            return _Command(lambda: online.active.cycle())
        if tuple(tokens) == ("online", "stopactiveapp"):
            return _Command(lambda: online.active.halt())
        raise KeyError(tokens)


class _DeviceId(object):
    def __init__(self, version):
        self.type, self.id, self.version = 4096, "0000 0001", version


class _DeviceDescription(object):
    def __init__(self, version):
        self.device_id = _DeviceId(version)


class _DeviceRepository(object):
    def get_all_devices(self):
        return [_DeviceDescription(v) for v in ("3.5.9.0", "3.5.22.40", "3.5.17.0")]


device_repository = _DeviceRepository()


class FakeObject(object):
    def __init__(self, name, type_guid, parent=None, decl=None, impl=None, folder=False, graphical=False):
        self._name = name
        self.type = type_guid
        self.guid = str(uuid.uuid4())
        self.parent = parent
        self.is_folder = folder
        self.is_device = type_guid == G_DEVICE
        self._device_version = "3.5.21.0"
        self._module_id = None  # set for a module (a device inside its owner device)
        self._simulation = False
        self._children = []
        self._decl = _Text(decl) if decl is not None else None
        self._impl = _Text(impl) if impl is not None else None
        self._graphical = graphical
        if parent is not None:
            parent._children.append(self)

    # tree
    def get_name(self):
        return self._name

    def get_children(self, recursive=False):
        if not recursive:
            return list(self._children)
        out = []
        for c in self._children:
            out.append(c)
            out.extend(c.get_children(True))
        return out

    def remove(self):
        self.parent._children.remove(self)
        _mark_dirty()

    def rename(self, new):
        self._name = new
        _mark_dirty()

    # text
    @property
    def has_textual_declaration(self):
        return self._decl is not None

    @property
    def has_textual_implementation(self):
        return self._impl is not None and not self._graphical

    @property
    def textual_declaration(self):
        return self._decl

    @property
    def textual_implementation(self):
        return self._impl if not self._graphical else None

    # creation
    def _check(self, name):
        if any(c._name.lower() == name.lower() for c in self._children):
            raise Exception("An object named %s already exists" % name)

    def create_pou(self, name, type=PouType.Program, language=None, return_type=None):
        self._check(name)
        if type == PouType.Function and not return_type:
            raise ValueError("Specified argument was out of the range of valid values.\nParameter name: return_type")
        kw = {"Program": "PROGRAM", "FunctionBlock": "FUNCTION_BLOCK", "Function": "FUNCTION"}[type]
        head = "%s %s%s" % (kw, name, (" : " + return_type) if return_type else "")
        _mark_dirty()
        return FakeObject(name, G_POU, self, head + "\nVAR\nEND_VAR\n", "")

    def create_method(self, name, return_type=None, language=None):
        self._check(name)
        g = G_ITF_METHOD if self.type == G_ITF else G_METHOD
        _mark_dirty()
        return FakeObject(name, g, self, "METHOD %s%s\nVAR_INPUT\nEND_VAR\n" % (name, (" : " + return_type) if return_type else ""),
                          None if g == G_ITF_METHOD else "")

    def create_property(self, name, return_type="int", language=None):
        self._check(name)
        p = FakeObject(name, G_PROP, self, "PROPERTY %s : %s\n" % (name, return_type))
        FakeObject("Get", G_ACC, p, "VAR\nEND_VAR\n", "")
        FakeObject("Set", G_ACC, p, "VAR\nEND_VAR\n", "")
        _mark_dirty()
        return p

    def create_action(self, name, language=None):
        self._check(name)
        _mark_dirty()
        return FakeObject(name, G_ACTION, self, None, "")

    def create_interface(self, name, baseInterfaces="__System.IQueryInterface"):
        self._check(name)
        ext = (" EXTENDS " + baseInterfaces) if baseInterfaces else ""
        _mark_dirty()
        return FakeObject(name, G_ITF, self, "INTERFACE %s%s\n" % (name, ext))

    def create_dut(self, name, type=DutType.Structure, baseType=None):
        self._check(name)
        body = {"Structure": "STRUCT\nEND_STRUCT", "Enumeration": "(\n    A := 0\n)", "Alias": "INT", "Union": "UNION\nEND_UNION"}[type]
        _mark_dirty()
        return FakeObject(name, G_DUT, self, "TYPE %s :\n%s\nEND_TYPE\n" % (name, body))

    def create_gvl(self, name):
        self._check(name)
        _mark_dirty()
        return FakeObject(name, G_GVL, self, "VAR_GLOBAL\nEND_VAR\n")

    def create_folder(self, name):
        self._check(name)
        _mark_dirty()
        return FakeObject(name, G_FOLDER, self, folder=True)

    # PLCopenXML (graphical bodies get an SFC; the shape follows CODESYS V3.5 SP21's export)
    def export_xml(self, reporter, path, recursive):
        body = ('<SFC>\n<step localId="0" initialStep="true" name="Init">\n<addData><data name="x"><attributes /></data></addData>\n</step>\n</SFC>'
                if self._graphical else '<ST><xhtml xmlns="http://www.w3.org/1999/xhtml">%s</xhtml></ST>' % (self._impl.text if self._impl else ""))
        with open(path, "w", encoding="utf-8-sig") as f:
            f.write('<?xml version="1.0" encoding="utf-8"?>\n<project xmlns="http://www.plcopen.org/xml/tc6_0200">\n'
                    '<types><pous>\n<pou name="%s" pouType="program">\n<interface><addData><data name="a" /></addData></interface>\n'
                    '<body>\n%s\n</body>\n</pou>\n</pous></types>\n</project>\n' % (self._name, body))

    def import_xml(self, reporter, path):
        import re as _re
        with open(path, "r", encoding="utf-8-sig") as f:
            xml = f.read()
        for m in _re.finditer(r'<pou name="([^"]+)" pouType="(\w+)">', xml):
            body = xml[m.end():]
            graphical = "<SFC>" in body.split("</pou>")[0]
            decl = "%s %s\nVAR\nEND_VAR\n" % ({"program": "PROGRAM", "functionBlock": "FUNCTION_BLOCK"}.get(m.group(2), "PROGRAM"), m.group(1))
            FakeObject(m.group(1), G_POU, self, decl, "", graphical=graphical)
        _mark_dirty()

    # device
    def get_device_identification(self):
        # A module answers with its owner's identification, as in CODESYS.
        owner = self
        while owner._module_id and owner.parent is not None:
            owner = owner.parent
        return _DeviceId(owner._device_version)

    def get_module_identification(self):
        # As in CODESYS and Machine Expert (Scripting 4.1): a string, empty when not a module.
        return self._module_id or ""

    def update(self, device_id):
        self._device_version = device_id.version
        _mark_dirty()

    def get_simulation_mode(self):
        return self._simulation

    def set_simulation_mode(self, on):
        if not projects.primary.ignores_simulation:
            self._simulation = on
        _mark_dirty()

    def is_enabled(self):
        return True

    def export_io_mappings_as_csv(self, path):
        with open(path, "w") as f:
            f.write("//CoDeSys Mapping Export V1.2\n"
                    "//Mapped variable,//Parameter name @ counter in device,//Unit,//Description,//IEC address,//Device name\n"
                    "Application.GVL_IO.rLevel,Input@1,m,Level,%ID0,Device\n"
                    ",Input@2,,Spare,%ID4,Device\n")

    # application
    def clean(self):
        system._messages = [_Msg("Text", "Clean: done")]

    def generate_code(self):
        system._messages.append(_Msg("Text", "Generate code: done"))

    def create_task_configuration(self):
        _mark_dirty()
        return FakeObject("Task Configuration", G_TASKCFG, self)

    # task configuration
    def create_task(self, name):
        self._check(name)
        _mark_dirty()
        return FakeTask(name, self, [])

    # application
    def build(self):
        system._messages = []
        system._messages.append(_Msg("Text", "------ Build started: Application: Device.Application -------"))
        errors = 0
        for o in self.get_children(True):
            impl = o._impl.text if o._impl is not None else ""
            if "ERROR_HERE" in impl:
                errors += 1
                system._messages.append(_Msg("Error", "Unknown identifier 'ERROR_HERE'", o, "Line 1, Column 1 (Impl)", "C", 46))
        system._messages.append(_Msg("Text", "Compile complete -- %d errors, 0 warnings" % errors))


class FakeLibMan(FakeObject):
    def __init__(self, parent):
        FakeObject.__init__(self, "Library Manager", G_LIBMAN, parent)
        self._libs = ["Standard, * (System)", "Util, * (System)"]

    @property
    def references(self):
        return [_LibRef(n) for n in self._libs]

    def get_libraries(self, recursive=False):
        return list(self._libs)

    def remove_library(self, name):
        self._libs = [n for n in self._libs if n != name]
        _mark_dirty()

    def add_library(self, name):
        if "," not in name:
            raise Exception("Library '%s' not found in repository" % name)
        self._libs.append(name)
        _mark_dirty()


class _LibRef(object):
    def __init__(self, name):
        self.name = name
        self.is_placeholder = False
        self.is_managed = True


class _PouCall(object):
    def __init__(self, name):
        self.pou_name = name


class _PouCalls(object):
    """A task's program calls (IScriptPouObjectCollection)."""
    def __init__(self, names):
        self._calls = [_PouCall(n) for n in names]

    def __iter__(self):
        return iter(list(self._calls))

    def __len__(self):
        return len(self._calls)

    def add(self, name, comment=""):
        self._calls.append(_PouCall(name))
        _mark_dirty()

    def insert(self, index, name, comment=""):
        self._calls.insert(index, _PouCall(name))
        _mark_dirty()

    def remove(self, key):
        # As in CODESYS V3.5 SP21 (Scripting 4.1 and 4.2): by name it returns without
        # removing anything, by index it fails.
        if isinstance(key, int):
            raise Exception("The item was not found in the specified Collection")

    def names(self):
        return [c.pou_name for c in self._calls]


class _Watchdog(object):
    def __init__(self):
        self.enabled = False
        self.time = ""
        self.time_unit = "ms"
        self.sensitivity = "1"


class FakeTask(FakeObject):
    def __init__(self, name, parent, pous):
        FakeObject.__init__(self, name, G_TASK, parent)
        self.is_task = True
        self.interval = "t#20ms"
        self.interval_unit = "ms"
        self.priority = "1"
        self.kind_of_task = "Cyclic"
        self.event = ""
        self.core_binding = -2  # CODESYS: not bound to a core
        self.watchdog = _Watchdog()
        self.pous = _PouCalls(pous)


class _Msg(object):
    def __init__(self, severity, text, obj=None, pos=None, prefix=None, number=None):
        self.severity, self.text, self.object, self.position_text = severity, text, obj, pos
        self.prefix, self.number = prefix, number


class FakeProject(object):
    def __init__(self, path):
        self.path = path
        self.dirty = False
        self._roots = []
        self.active_application = None
        self.ignores_simulation = False  # a device that won't enter simulation mode
        self.online_to_controller = False  # the application is already logged in to a controller

    def get_children(self, recursive=False):
        return list(self._roots)

    def get_name(self):  # CODESYS projects don't expose this; mimic by raising
        raise AttributeError("get_name")

    def save(self):
        with open(self.path, "w", encoding="utf-8") as f:
            json.dump(_dump(self), f, ensure_ascii=False)
        self.dirty = False

    def close(self):
        projects.primary = None

    def save_archive(self, path):
        with open(path, "w", encoding="utf-8") as f:
            json.dump(_dump(self), f, ensure_ascii=False)


def _mark_dirty():
    if projects.primary is not None:
        projects.primary.dirty = True


def _sample(proj, device_version="3.5.21.0"):
    dev = FakeObject("Device", G_DEVICE, None)
    dev._device_version = device_version
    proj._roots.append(dev)
    plc = FakeObject("Plc Logic", G_PLCLOGIC, dev)
    app = FakeObject("Application", G_APP, plc)
    proj.active_application = app
    FakeLibMan(app)
    FakeObject("PLC_PRG", G_POU, app, "PROGRAM PLC_PRG\nVAR\n    nCount : INT;\nEND_VAR\n", "nCount := nCount + 1;\n")
    fb = FakeObject("FB_Pump", G_POU, app, "FUNCTION_BLOCK FB_Pump\nVAR_INPUT\n    bRun : BOOL;\nEND_VAR\nVAR\n    _rSpeed : REAL;\nEND_VAR\n", "")
    FakeObject("Start", G_METHOD, fb, "METHOD Start : BOOL\n", "Start := TRUE;\n")
    p = FakeObject("Speed", G_PROP, fb, "PROPERTY Speed : REAL\n")
    FakeObject("Get", G_ACC, p, "VAR\nEND_VAR\n", "Speed := _rSpeed;\n")
    FakeObject("Set", G_ACC, p, "VAR\nEND_VAR\n", "_rSpeed := Speed;\n")
    FakeObject("SEQ_Fill", G_POU, app, "PROGRAM SEQ_Fill\nVAR\nEND_VAR\n", "", graphical=True)
    FakeObject("E_Mode", G_DUT, app, "{attribute 'qualified_only'}\nTYPE E_Mode :\n(\n    MANUAL := 0,\n    AUTO := 1\n);\nEND_TYPE\n")
    FakeObject("GVL_IO", G_GVL, app, "VAR_GLOBAL\n    rLevel : REAL;\nEND_VAR\n")
    cfg = FakeObject("Taskkonfiguration", G_TASKCFG, app)
    FakeTask("MainTask", cfg, ["PLC_PRG"])


def _dump(proj):
    def rec(o):
        d = {"name": o._name, "type": o.type, "folder": o.is_folder, "graphical": o._graphical,
             "decl": o._decl.text if o._decl else None, "impl": o._impl.text if o._impl else None,
             "app": o is proj.active_application, "device_version": o._device_version, "simulation": o._simulation, "children": [rec(c) for c in o._children]}
        if isinstance(o, FakeLibMan):
            d["libs"] = o._libs
        if isinstance(o, FakeTask):
            d["pous"] = o.pous.names()
        if isinstance(o, FakeTrace):
            d["trace"] = o.dump()
        return d
    return {"fake": True, "roots": [rec(r) for r in proj._roots]}


def _load(proj, data):
    def rec(d, parent):
        if d["type"] == G_LIBMAN:
            o = FakeLibMan(parent)
            o._libs = d.get("libs", [])
        elif d["type"] == G_TASK:
            o = FakeTask(d["name"], parent, d.get("pous", []))
        else:
            o = FakeObject(d["name"], d["type"], parent, d["decl"], d["impl"], d["folder"], d["graphical"])
        o._device_version = d.get("device_version", "3.5.21.0")
        if parent is None:
            proj._roots.append(o)
        if d.get("app"):
            proj.active_application = o
        for c in d["children"]:
            rec(c, o)
    for r in data["roots"]:
        rec(r, None)


G_TRACE = "fake-trace-object"


class _TraceVar(object):
    def __init__(self):
        self.variable_name = ""
        self.graph_color = 0
        self.graph_type = "LINES"
        self.enabled = False


class _TraceAxis(object):
    def __init__(self):
        self.mode = "Auto"
        self.min_val = 0.0
        self.max_val = 0.0
        self.tickmark_fixed_spacing = False
        self.tickmark_fixed_distance = 0.0
        self.tickmark_fixed_subdivisions = 0
        self.draw_grid = False
        self.description = ""
        self.draw_description = False


class _TraceDiagram(object):
    def __init__(self):
        self.name = "Diagram"
        self.y_axis = _TraceAxis()
        self.variables = []

    def add_diagram_variable(self, tv, add):
        self.variables.append(tv)


class _TraceList(list):
    def __init__(self, make, owner=None):
        list.__init__(self)
        self._make = make
        self._owner = owner

    def _check(self, what):
        if self._owner is not None and self._owner.legacy:
            raise ValueError("It's not possible to %s diagrams in legacy mode" % what)

    def add(self):
        self._check("add")
        x = self._make()
        self.append(x)
        return x

    def clear(self):
        self._check("clear")
        del self[:]


class FakeTrace(FakeObject):
    """The trace script driver's object as in 3.5.21: variable list and diagrams, no buffer
    size property. A new trace has no diagrams and is in legacy mode, where diagrams can't
    be added or cleared until its record is switched (fake_record_edit)."""
    def __init__(self, name, parent, task):
        FakeObject.__init__(self, name, G_TRACE, parent)
        self.is_trace_object = True
        self.task_name = task
        self.every_n_cycles = 1
        self.trigger_enabled = False
        self.record_condition = ""
        self.legacy = True
        self.buffer_entries = 100
        self.variable_list = _TraceList(_TraceVar)
        self.diagrams = _TraceList(_TraceDiagram, self)

    def fake_record_edit(self, diagrams, buffer_size):
        """What the watcher does on the real trace record (AssureDiagramConfiguration, uiBufferEntries)."""
        _mark_dirty()
        if diagrams:
            self.legacy = False
        if buffer_size:
            self.buffer_entries = int(buffer_size)
            return int(buffer_size)
        return None

    def dump(self):
        def var(v):
            return {"name": v.variable_name, "color": v.graph_color, "type": v.graph_type, "enabled": v.enabled}
        return {"task": self.task_name, "every_n_cycles": self.every_n_cycles, "guid": self.guid,
                "legacy": self.legacy, "buffer_entries": self.buffer_entries,
                "trigger_enabled": self.trigger_enabled, "record_condition": self.record_condition,
                "variables": [var(v) for v in self.variable_list],
                "diagrams": [{"name": d.name, "axis": dict(d.y_axis.__dict__), "variables": [v.variable_name for v in d.variables]} for d in self.diagrams]}


class _TraceDriver(object):
    def create(self, app, name, task):
        _mark_dirty()
        return FakeTrace(name, app, task)


trace = _TraceDriver()


class _Projects(object):
    def __init__(self):
        self.primary = None

    def open(self, path, update_flags=None):
        proj = FakeProject(path)
        with open(path, "r", encoding="utf-8") as f:
            raw = f.read()
        if raw.startswith("{"):
            _load(proj, json.loads(raw))
        else:
            _sample(proj, "3.1.3.0" if raw.startswith("OLD-TEMPLATE") else "3.5.21.0")
            proj.ignores_simulation = raw.startswith("NO-SIMULATION")
            proj.online_to_controller = raw.startswith("ONLINE-CONTROLLER")
            if raw.startswith("MODULES"):
                # A Machine Expert style controller: local I/O and an embedded function as modules.
                dev = proj._roots[0]
                for name, module_id in (("DM72F0", "DM72F0_slot1"), ("Embedded_Encoder", "ENC_0")):
                    m = FakeObject(name, G_DEVICE, dev)
                    m._module_id = module_id
        self.primary = proj
        return proj

    def create(self, path, primary=True):
        proj = FakeProject(path)
        self.primary = proj
        return proj

    def open_archive(self, archivefile, projectpath, overwrite, password, user=None, user_password=None, update_flags=None):
        # the fake's archive is a copy of the project file
        with open(archivefile, "r", encoding="utf-8") as src, open(projectpath, "w", encoding="utf-8") as dst:
            dst.write(src.read())
        return self.open(projectpath)


class _System(object):
    def __init__(self):
        self._messages = []
        self.prompt_handling = None
        self.commands = _Commands()

    def get_message_categories(self, active=True):
        return ["{97F48D64-A2A3-4856-B640-75C046E37EA9}", "{194B48A9-AB51-43ae-B9A9-51D3EDAADDF3}"]

    def get_message_category_description(self, cat):
        return "Build" if cat.startswith("{97") else "Script Messages"

    def get_message_objects(self, cat, severities=None):
        return list(self._messages) if cat.startswith("{97") else []


projects = _Projects()
system = _System()
