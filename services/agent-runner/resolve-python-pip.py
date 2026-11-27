"""Fixed pip23 entry point: keep build indexes separate from runtime hash locks.

The helper is also used by nested build installs, so a source build backend can
resolve its own build requirements without opening the runtime lock's index.
All URLs still terminate at the container's bounded local registry transport.
"""
import os
import sys
from pip._internal.build_env import BuildEnvironment
from pip._internal.cli.main import main

registry = os.environ["SKOOB_PYTHON_BUILD_REGISTRY"]
original = BuildEnvironment._install_requirements


class BuildFinder:
    def __init__(self, finder):
        self.finder = finder
        self.index_urls = [registry + "/build/simple/"]
        self.find_links = []

    def __getattr__(self, name):
        return getattr(self.finder, name)


def install_build_requirements(_pip_runnable, finder, requirements, prefix, *, kind):
    return original(__file__, BuildFinder(finder), requirements, prefix, kind=kind)


BuildEnvironment._install_requirements = staticmethod(install_build_requirements)
# pip's build subprocess otherwise falls back to its own 15-second timeout and
# five retries. Use the same bounded transport policy at every nesting level.
args = sys.argv[1:]
boundary = args.index("--") if "--" in args else len(args)
args[boundary:boundary] = ["--retries=0", "--timeout=120", "--use-pep517"]
sys.exit(main(["--disable-pip-version-check", *args]))
