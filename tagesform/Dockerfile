FROM --platform=$BUILDPLATFORM golang:1.27-alpine AS build
ARG TARGETOS TARGETARCH
ENV CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH
WORKDIR /src
# Feste suuntool-Version; Prüfsumme kommt aus der Go-Checksum-Datenbank.
RUN mkdir /tool && cd /tool && go mod init tool && go get github.com/tajchert/suuntool@v0.10.0 && go build -trimpath -ldflags="-s -w" -o /out/suuntool github.com/tajchert/suuntool
COPY go.mod go.sum ./
RUN go mod download
COPY *.go ./
COPY web ./web
ARG VERSION=dev
RUN go build -trimpath -ldflags="-s -w -X main.version=${VERSION}" -o /out/tagesform .

FROM alpine:3.22
RUN apk add --no-cache ca-certificates
COPY --from=build /out/ /usr/local/bin/
USER 1000:1000
EXPOSE 8080
HEALTHCHECK --interval=60s --timeout=5s --start-period=10s CMD ["tagesform", "health"]
ENTRYPOINT ["tagesform"]
