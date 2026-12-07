#!/bin/sh
# Builds opensilex-portal.jar with any JDK 17+:  sh tools/modules/opensilex-portal/build.sh <output.jar>
set -e
here=$(cd "$(dirname "$0")" && pwd)
out=$1
[ -n "$out" ] || { echo "usage: build.sh <output.jar>" >&2; exit 1; }
tmp=$(mktemp -d)
javac --release 17 -d "$tmp/stub" "$here/stub/org/opensilex/OpenSilexModule.java"
javac --release 17 -cp "$tmp/stub" -d "$tmp/classes" "$here/java/org/opensilex/portal/PortalModule.java"
cp -r "$here/jar/." "$tmp/classes/"
# PHIS names a module after Implementation-Title; the browser asks for the script by that name.
printf 'Implementation-Title: opensilex-portal\nImplementation-Version: 1\n' > "$tmp/manifest"
jar --create --file "$out" --manifest "$tmp/manifest" -C "$tmp/classes" .
rm -r "$tmp"
