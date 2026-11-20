from django.test.runner import DiscoverRunner
from django.test.utils import override_settings


# Production-strength PBKDF2 costs ~0.4s per hashed password, and most tests
# create several users, so it dominated test time. Tests only need a working
# hasher; the defaults stay after MD5 so any stored PBKDF2 hash still verifies.
TEST_PASSWORD_HASHERS = [
    "django.contrib.auth.hashers.MD5PasswordHasher",
    "django.contrib.auth.hashers.PBKDF2PasswordHasher",
    "django.contrib.auth.hashers.PBKDF2SHA1PasswordHasher",
    "django.contrib.auth.hashers.Argon2PasswordHasher",
    "django.contrib.auth.hashers.BCryptSHA256PasswordHasher",
    "django.contrib.auth.hashers.ScryptPasswordHasher",
]


class FastHasherDiscoverRunner(DiscoverRunner):
    def setup_test_environment(self, **kwargs):
        super().setup_test_environment(**kwargs)
        self._fast_hashers = override_settings(PASSWORD_HASHERS=TEST_PASSWORD_HASHERS)
        self._fast_hashers.enable()

    def teardown_test_environment(self, **kwargs):
        self._fast_hashers.disable()
        super().teardown_test_environment(**kwargs)
