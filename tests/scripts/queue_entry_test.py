"""Exercise the real queue helper offline. Only the GitHub response is synthetic."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / '.github/workflows'))
import queue_entry as queue

BRANCH = 'claude/next-1-1'
REPO = 'sedecim-com/Accounting'


class QueueEntryTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(directory.name)
        env = patch.dict(os.environ, {
            'PATH': os.environ['PATH'], 'HOME': directory.name, 'GIT_CONFIG_NOSYSTEM': '1',
            'GITHUB_REPOSITORY': REPO, 'GITHUB_ENV': 'output', 'GITHUB_EVENT_PATH': 'event.json',
        }, clear=True)
        env.start()
        self.addCleanup(env.stop)
        git = queue.git
        git('init', '-q', '-b', 'base')
        git('config', 'user.name', 'Fixture')
        git('config', 'user.email', 'fixture@example.invalid')
        git('commit', '-qm', 'Start', '--allow-empty')
        git('checkout', '-qb', 'topic')
        Path('change').write_text('candidate')
        git('add', 'change')
        git('commit', '-qm', 'Topic')
        head = git('rev-parse', 'HEAD')
        git('checkout', '-q', 'base')
        Path('other').write_text('base')
        git('add', 'other')
        git('commit', '-qm', 'Advance base')
        base = git('rev-parse', 'HEAD')
        git('update-ref', 'refs/remotes/origin/' + BRANCH, base)
        git('merge', '--no-ff', '-qm', 'Group', 'topic')
        group = os.environ['GITHUB_SHA'] = git('rev-parse', 'HEAD')
        self.event = dict(action='checks_requested', merge_group=dict(
            base_ref='refs/heads/' + BRANCH, head_sha=group, base_sha=base))
        self.pr = dict(number=42, title='Check the queue', createdAt='2026-12-01T00:00:00Z',
                       author=dict(login='fixture'), headRefOid=head, headRefName='topic',
                       baseRefName=BRANCH, headRepository=dict(nameWithOwner=REPO))
        self.entry = dict(position=1, baseCommit=dict(oid=base), headCommit=dict(oid=group),
                          pullRequest=self.pr)
        self.data = dict(data=dict(repository=dict(mergeQueue=dict(entries=dict(nodes=[self.entry])))))

    def resolve(self):
        Path('event.json').write_text(json.dumps(self.event))
        real = subprocess.check_output

        def offline(args, **kwargs):
            if args[0] == 'git':
                return real(args, **kwargs)
            self.assertEqual(args, ['gh', 'api', 'graphql', '-f', 'query=' + queue.QUERY,
                                    '-f', 'branch=' + BRANCH])
            return json.dumps(self.data).encode()

        with patch.object(subprocess, 'check_output', offline):
            queue.main()

    def test_exports_pr_metadata_not_group_head(self):
        self.resolve()
        self.assertEqual(dict(line.split('=', 1) for line in Path('output').read_text().splitlines()), {
            'BASE_REF': BRANCH, 'HEAD_REF': 'topic', 'BASE_REPO': REPO, 'HEAD_REPO': REPO,
            'HEAD_SHA': queue.git('rev-parse', 'topic'), 'PR_TITLE': 'Check the queue',
            'PR_CREATED_AT': self.pr['createdAt'], 'PR_AUTHOR': 'fixture',
        })

    def test_rejects_mismatches_before_export(self):
        for target, field, value in [
            (self.data, 'errors', [{'message': 'unavailable'}]),
            (self.event, 'action', 'destroyed'), (self.entry, 'position', 2),
            (self.entry, 'baseCommit', {'oid': 'a' * 40}),
            (self.entry, 'headCommit', {'oid': 'b' * 40}),
            (self.pr, 'headRepository', {'nameWithOwner': 'other/Accounting'}),
            (self.pr, 'baseRefName', 'develop'), (self.pr, 'title', 'two\nlines'),
            (self.pr, 'headRefOid', self.event['merge_group']['base_sha']),
        ]:
            with self.subTest(field=field), patch.dict(target, {field: value}):
                with self.assertRaises(ValueError):
                    self.resolve()
                self.assertFalse(Path('output').exists())

    def test_rejects_stale_remote_base(self):
        queue.git('update-ref', 'refs/remotes/origin/' + BRANCH, 'topic')
        with self.assertRaises(ValueError):
            self.resolve()
        self.assertFalse(Path('output').exists())

    def test_rejects_wrong_checkout(self):
        queue.git('checkout', '-q', 'topic')
        with self.assertRaises(ValueError):
            self.resolve()
        self.assertFalse(Path('output').exists())


if __name__ == '__main__':
    unittest.main()
