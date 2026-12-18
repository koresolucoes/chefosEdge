Name: chefos-edge-pilot
Version: 0.1.0
Release: 0.2.pilot%{?dist}
Summary: ChefOS Edge private laboratory pilot
License: Proprietary
ExclusiveArch: x86_64
Source0: chefos-edge-pilot.tar
Source1: chefos-edge-pilot.service
Requires: nodejs24
Requires: openssl
Requires: glibc
Requires: libstdc++
# The upstream build keeps pinned private runtimes together in /usr/lib.
# The pilot contains vendor binaries and is exercised as the complete bundle.
%global __requires_exclude_from ^/usr/lib/chefos-edge-pilot/.*
%global __provides_exclude_from ^/usr/lib/chefos-edge-pilot/.*
%global debug_package %{nil}
%global __brp_strip %{nil}
%global __brp_strip_static_archive %{nil}
%global __brp_strip_comment_note %{nil}

%description
Private ChefOS Edge pilot for laboratory use with fictional data.
Initial execution listens only on loopback. The service is disabled by default.

%prep
%setup -q -c -T
tar -xf %{SOURCE0}
# Native PostgreSQL build-only test binaries carry the upstream build path.
rm -rf node_modules/@embedded-postgres/linux-x64/native/lib/postgresql/pgxs/src/test

%install
install -d %{buildroot}/usr/lib/chefos-edge-pilot
cp -a . %{buildroot}/usr/lib/chefos-edge-pilot/
install -Dm0644 %{SOURCE1} %{buildroot}/usr/lib/systemd/system/chefos-edge-pilot.service

%files
/usr/lib/chefos-edge-pilot
/usr/lib/systemd/system/chefos-edge-pilot.service
