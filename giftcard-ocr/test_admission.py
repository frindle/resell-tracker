"""queue_worker.Admission: extra OCR reads start only while the container has idle cores and the host is calm."""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import queue_worker as qw  # noqa: E402


class Host:
    """Fake /sys and /proc: an 8-core quota, CPU usage advanced by hand, calm unless told otherwise."""

    def __init__(self):
        self.t, self.usage_s = 1000.0, 0.0
        self.files = {"/sys/fs/cgroup/cpu.max": "800000 100000\n",
                      "/proc/pressure/cpu": "some avg10=1.00 avg60=1.00 avg300=1.00 total=1\n",
                      "/proc/pressure/memory": "some avg10=0.00 avg60=0.00 avg300=0.00 total=1\n",
                      "/proc/meminfo": "MemTotal: 263000000 kB\nMemAvailable: 100000000 kB\n"}

    def read(self, path):
        if path == "/sys/fs/cgroup/cpu.stat":
            return f"usage_usec {int(self.usage_s * 1e6)}\nuser_usec 1\n"
        return self.files.get(path)

    def run(self, seconds, cores):
        self.t += seconds
        self.usage_s += seconds * cores


class AdmissionTest(unittest.TestCase):
    def setUp(self):
        self.h = Host()
        self.a = qw.Admission(read=self.h.read, clock=lambda: self.h.t)

    def check(self, rank=1, seconds=5, cores=3.5):
        self.h.run(seconds, cores)
        return self.a.may_start(rank)

    def one_read_settled(self):
        self.a.started()
        self.h.run(qw.SETTLE_S, 3.5)
        self.a.may_start(1)  # first sample

    def test_no_extra_read_while_nothing_runs(self):
        self.assertFalse(self.check(cores=0.5))
        self.assertFalse(self.check(cores=0.5))

    def test_second_read_once_the_first_has_settled_and_cores_are_idle(self):
        self.one_read_settled()
        self.assertTrue(self.check(cores=4.0))       # 8 - 4 = 4 idle >= 3

    def test_not_while_the_first_read_is_settling(self):
        self.a.started()
        self.a.may_start(1)
        self.assertFalse(self.check(seconds=4, cores=1.0))

    def test_not_without_idle_cores(self):
        self.one_read_settled()
        self.assertFalse(self.check(cores=5.5))      # 2.5 idle < 3

    def test_third_needs_two_running(self):
        self.one_read_settled()
        self.assertFalse(self.check(rank=2, cores=1.0))
        self.a.started()
        self.h.run(qw.SETTLE_S, 7.0)
        self.a.may_start(2)
        self.assertFalse(self.check(rank=2, cores=7.0))  # 8-core cap: no room for a third
        self.h.files["/sys/fs/cgroup/cpu.max"] = "1200000 100000\n"
        self.assertTrue(self.check(rank=2, cores=7.5))   # 12-core cap: 4.5 idle

    def test_host_cpu_or_memory_pressure_blocks(self):
        self.one_read_settled()
        self.h.files["/proc/pressure/cpu"] = "some avg10=35.00 avg60=1.00 avg300=1.00 total=1\n"
        self.assertFalse(self.check(cores=3.5))
        self.h.files["/proc/pressure/cpu"] = "some avg10=1.00 avg60=1.00 avg300=1.00 total=1\n"
        self.h.files["/proc/pressure/memory"] = "some avg10=9.00 avg60=0.00 avg300=0.00 total=1\n"
        self.assertFalse(self.check(cores=3.5))

    def test_low_host_memory_blocks(self):
        self.one_read_settled()
        self.h.files["/proc/meminfo"] = "MemTotal: 263000000 kB\nMemAvailable: 2000000 kB\n"
        self.assertFalse(self.check(cores=3.5))

    def test_missing_pressure_files_do_not_block_but_missing_cpu_stat_does(self):
        self.one_read_settled()
        del self.h.files["/proc/pressure/cpu"], self.h.files["/proc/pressure/memory"]
        self.assertTrue(self.check(cores=3.5))
        self.h.read = lambda p: None
        a = qw.Admission(read=self.h.read, clock=lambda: self.h.t)
        a.started()
        self.h.run(60, 1)
        a.may_start(1)
        self.h.run(5, 1)
        self.assertFalse(a.may_start(1))

    def test_finished_reads_free_the_rank(self):
        self.one_read_settled()
        self.a.finished()
        self.assertFalse(self.check(cores=0.5))


class StartTest(unittest.TestCase):
    def test_the_count_follows_each_job(self):
        seen = []

        class A(qw.Admission):
            def started(self):
                super().started()
                seen.append(self.running)

        a = A(read=lambda p: None)
        posts = []

        def post(*args):
            posts.append(a.running)
            return 200, b"{}"

        # run one wrapped post the way start() builds it, without threads or a queue
        orig = qw.threading.Thread

        class NoThread:
            def __init__(self, target, args, kwargs, daemon):
                self.args = args

            def start(self):
                self.args[2]("ocr", "", "image/png", b"x", "")

        qw.threading.Thread = NoThread
        try:
            qw.start("http://q", "", post, 1, admission=a)
        finally:
            qw.threading.Thread = orig
        self.assertEqual((seen, posts, a.running), ([1], [1], 0))


if __name__ == "__main__":
    unittest.main()
