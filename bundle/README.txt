scripts/update-nas.sh downloads the prebuilt app (sfm-bundle.tar.gz) into this
folder from the "nas-latest" GitHub release, and docker/Dockerfile.bundle turns
it into the image. That way the NAS never runs npm install or a build.
The tarball itself is not committed.
