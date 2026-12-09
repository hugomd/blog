{{% 100daystooffload %}}

## Sidenotes and notes

Before {{< sidenote "two paragraphs" 41 >}}First **bold** paragraph.

Second paragraph with a [link](https://example.com/).{{< /sidenote >}} after.

* A list with {{% sidenote "Markdown **label**" 42 %}}An *italic* aside.{{% /sidenote %}} inside it.

{{% note %}}
A **Markdown** note with two paragraphs.

Second paragraph.
{{% /note %}}

{{< note >}}An HTML note with <strong>emphasis</strong>.{{< /note >}}

## Chroma and literal examples

This HCL block follows a paragraph without an empty line:
{{< highlight hcl "linenos=table,linenostart=40,hl_lines=2 4-5,lineanchors=example,anchorlinenos=true" >}}
first = "one"
second = "two"
third = 3
fourth = true
fifth = "five"
{{< / highlight >}}

{{< highlight markdown >}}
{{</* statictweet "1310553323527745537" */>}}
{{%/* 100daystooffload */%}}
{{< /highlight >}}

## References and images

[An existing post]({{< relref "now-review-app-post.md" >}}).

{{< image src="/spike/photos/00000000000000000000000000000001/640.jpg" alt="A <b>New York</b> photograph" position="center" style="max-width: 320px; border-radius: 8px;" >}}

## Static social embeds

{{< statictweet "1310553323527745537" >}}

{{< pleroma "soykaf.org" "A5bLRz1f4U8hk8SPfE" >}}

## Gist

{{< gist hugomd 09c8b65f71133663e8c871bee52fe3f9 >}}

## Original gallery shortcode

Two public repository photographs; this is the original gallery shortcode, separate from the photostream.

{{< gallery match="images/[14].JPG" sortOrder="desc" rowHeight="180" margins="8" thumbnailResizeOptions="600x600 q90 Lanczos" imageResizeOptions="1280x1280 q85 Lanczos" previewType="blur" embedPreview=true thumbnailHoverEffect="enlarge" lastRow="nojustify" >}}
