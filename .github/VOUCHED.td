# Contributors outside the team whom the team trusts.
#
# Pull requests from people listed here are labelled vouch:trusted and are not
# subject to the PR limits (pr-limits.yml). The team does not need to be listed:
# people with write access, and people in TRIAGE_EXEMPTIONS.td, are trusted already.
#
# Syntax:
#   github:username
#   -github:username reason for denouncement
#
# A denounced account's pull requests are labelled vouch:denounced. The same
# name must not be both vouched and denounced; the workflows stop with an error.
# Keep entries sorted alphabetically, ignoring case. Only the copy on the
# default branch (dev) is read by the workflows. Add a name with a pull request.
