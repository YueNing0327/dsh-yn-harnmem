"""Register the submitted systems and launch an official Bench 2.2 runner."""
import sys

from harnmem_notes_online import (
    HarnMemNotesOnline, HarnMemNotesOnlineNatural,
)

DEFAULT_SYSTEM = HarnMemNotesOnline.name


def register(registry):
    for cls in (HarnMemNotesOnline, HarnMemNotesOnlineNatural):
        registry[cls.name] = cls


def main():
    from bench22.systems import REGISTRY
    register(REGISTRY)
    if len(sys.argv) < 2 or sys.argv[1] not in ('main', 'natural'):
        raise SystemExit('usage: python -m harnmem_entry {main|natural} [official runner arguments]')
    mode = sys.argv.pop(1)
    if mode == 'natural':
        from bench22 import natural as runner
        default = HarnMemNotesOnlineNatural.name
    else:
        from bench22 import runner
        default = DEFAULT_SYSTEM
    if not any(arg == '--system' or arg.startswith('--system=') for arg in sys.argv[1:]):
        sys.argv.extend(['--system', default])
    runner.main()


if __name__ == '__main__':
    main()
