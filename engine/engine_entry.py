import sys


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == 'resource-lease':
        # Keep the lock owner stdlib-only, including in the packaged engine.
        from art_engine.gpu_resources import main
        raise SystemExit(main(sys.argv[2:]))
    from art_engine.cli import main
    raise SystemExit(main())
